import type { Invocation } from "../cli/command.js";
import type { Context } from "../context.js";
import { defaultServices, listen, serveClient, type DaemonOptions, type ServiceName } from "../server/daemon.js";
import { inputSource, TimedOut } from "../server/wire.js";
import { unbin, type BStr } from "../util/bytes.js";
import { ExitError, fatal, GitError, strerror } from "../util/errors.js";
import { isDirectory } from "../util/fsutil.js";
import { unlessStopped } from "../util/until.js";

const USAGE = `usage: git daemon [--verbose] [--syslog] [--export-all]
           [--timeout=<n>] [--init-timeout=<n>] [--max-connections=<n>]
           [--strict-paths] [--base-path=<path>] [--base-path-relaxed]
           [--user-path | --user-path=<path>]
           [--interpolated-path=<path>]
           [--reuseaddr] [--pid-file=<file>]
           [--(enable|disable|allow-override|forbid-override)=<service>]
           [--access-hook=<path>]
           [--inetd | [--listen=<host_or_ipaddr>] [--port=<n>]
                      [--detach] [--user=<user> [--group=<group>]]
           [--log-destination=(stderr|syslog|none)]
           [<directory>...]
`;

const DEFAULT_PORT = 9418;

type Destination = "stderr" | "syslog" | "none";

export async function daemon({ ctx, args }: Invocation): Promise<number> {
  const services = defaultServices();
  let port = 0;
  let maxClients = 32;
  let inetd = false;
  let detach = false;
  let verbose = false;
  let destination: Destination | null = null;
  let pidFile: BStr | null = null;
  let user: BStr | null = null;
  let group: BStr | null = null;
  const hosts: BStr[] = [];
  const o: DaemonOptions = {
    roots: [],
    strictPaths: false,
    basePath: null,
    baseRelaxed: false,
    userPath: null,
    interpolated: null,
    exportAll: false,
    timeout: 0,
    initTimeout: 0,
    services,
    accessHook: null,
    informative: false,
    spawn: false,
    log: (text, level) => {
      if (verbose || level === "error") record(ctx, destination, text);
    },
  };

  const rule = (name: BStr): DaemonOptions["services"][ServiceName] => {
    if (!Object.hasOwn(services, name)) throw fatal(`No such service ${name}`);
    return services[name as ServiceName];
  };
  const seconds = (name: string, v: BStr): number => {
    if (!/^\s*\+?\d+$/.test(v)) throw fatal(`invalid ${name} '${v}', expecting a non-negative integer`);
    return Number(v);
  };
  const switches: Record<string, () => void> = {
    "--inetd": () => {
      inetd = true;
      destination ??= "syslog";
    },
    "--verbose": () => (verbose = true),
    "--syslog": () => (destination = "syslog"),
    "--export-all": () => (o.exportAll = true),
    "--strict-paths": () => (o.strictPaths = true),
    "--base-path-relaxed": () => (o.baseRelaxed = true),
    "--user-path": () => (o.userPath = ""),
    // The runtime always lets an address be used again.
    "--reuseaddr": () => {},
    "--detach": () => (detach = true),
    "--informative-errors": () => (o.informative = true),
    "--no-informative-errors": () => (o.informative = false),
  };
  const settings: Record<string, (v: BStr) => void> = {
    listen: (v) => hosts.push(v.toLowerCase()),
    port: (v) => {
      const [, sign, hex, octal, decimal] = /^\s*([-+]?)(?:0x([\da-f]+)|(0[0-7]*)|([1-9]\d*))$/i.exec(v) ?? [];
      const n = hex ? parseInt(hex, 16) : octal ? parseInt(octal, 8) : Number(decimal ?? NaN);
      if (Number.isNaN(n)) throw usage(ctx);
      port = sign === "-" ? -n : n % 65536;
    },
    "access-hook": (v) => (o.accessHook = v),
    timeout: (v) => (o.timeout = seconds("timeout", v)),
    "init-timeout": (v) => (o.initTimeout = seconds("init-timeout", v)),
    "max-connections": (v) => {
      if (!/^\s*[-+]?\d+$/.test(v)) throw fatal(`invalid max-connections '${v}', expecting an integer`);
      maxClients = Math.max(0, Number(v));
    },
    "base-path": (v) => (o.basePath = v),
    "interpolated-path": (v) => (o.interpolated = v),
    "user-path": (v) => (o.userPath = v),
    "pid-file": (v) => (pidFile = v),
    user: (v) => (user = v),
    group: (v) => (group = v),
    "log-destination": (v) => {
      if (v !== "stderr" && v !== "syslog" && v !== "none") throw fatal(`unknown log destination '${v}'`);
      destination = v;
    },
    enable: (v) => (rule(v).enabled = true),
    disable: (v) => (rule(v).enabled = false),
    "allow-override": (v) => (rule(v).overridable = true),
    "forbid-override": (v) => (rule(v).overridable = false),
  };

  try {
    let i = 0;
    for (; i < args.length && args[i]!.startsWith("-"); i++) {
      const arg = args[i]!;
      if (arg === "--") {
        i++;
        break;
      }
      const m = /^--([a-z-]+)=([^]*)$/.exec(arg);
      const set = m ? settings[m[1]!] : switches[arg];
      if (!set) throw usage(ctx);
      set(m ? m[2]! : "");
    }
    o.roots = args.slice(i);
    destination ??= detach ? "syslog" : "stderr";
    if (inetd && (port || hosts.length)) throw fatal("--listen= and --port= are incompatible with --inetd");
    if (inetd && (detach || user !== null || group !== null)) throw fatal("--detach, --user and --group are incompatible with --inetd");
    if (group !== null && user === null) throw fatal("--group supplied without --user");
    const account = user === null ? null : findAccount(ctx, user, group);
    if (o.strictPaths && !o.roots.length) throw fatal("option --strict-paths requires '<directory>' arguments");
    if (o.basePath !== null && !isDirectory(ctx.fs, ctx.abs(o.basePath))) throw fatal(`base-path '${o.basePath}' does not exist or is not a directory`);

    if (inetd) return await serveStdio(ctx, o);
    if (detach) return goAway(ctx, args, destination);
    o.spawn = true;
    if (pidFile !== null) writePid(ctx, pidFile);
    await listen(ctx, { hosts, port: port || DEFAULT_PORT, maxClients }, o);
    account?.become();
    o.log("Ready to rumble", "detail");
    return await unlessStopped(ctx.platform.stop, new Promise<number>(() => {}));
  } catch (e) {
    if (destination !== "syslog" || !(e instanceof GitError)) throw e;
    record(ctx, destination, `fatal: ${e.message}`);
    return 1;
  }
}

function usage(ctx: Context): ExitError {
  ctx.err(USAGE);
  return new ExitError(129);
}

function findAccount(ctx: Context, user: BStr, group: BStr | null): { become(): void } {
  const found = ctx.platform.account?.(user, group);
  if (found === undefined) throw fatal("--user not supported on this platform");
  if (found === "no user") throw fatal(`user not found - ${user}`);
  if (found === "no group") throw fatal(`group not found - ${group}`);
  return found;
}

function writePid(ctx: Context, file: BStr): void {
  try {
    ctx.fs.writeFile(ctx.abs(file), unbin(`${ctx.platform.pid()}\n`));
  } catch (e) {
    throw fatal(`could not open '${file}' for writing: ${strerror(e)}`);
  }
}

/** Carry on in the background, away from the terminal. */
function goAway(ctx: Context, args: readonly BStr[], destination: Destination): number {
  const { processes } = ctx.platform;
  if (!processes) throw fatal("--detach not supported on this platform");
  const rest = args.filter((a) => a !== "--detach" && !a.startsWith("--log-destination="));
  // Nobody would see what goes to standard error.
  const log = `--log-destination=${destination === "stderr" ? "none" : destination}`;
  processes.spawn(["git", "daemon", log, ...rest], { cwd: ctx.cwd, env: ctx.env, stdin: "ignore", stdout: "ignore", stderr: "ignore", detached: true });
  return 0;
}

/** One client, whom somebody else has connected to our standard input and output. */
async function serveStdio(ctx: Context, o: DaemonOptions): Promise<number> {
  const sink = {
    write: (data: Uint8Array): Promise<void> => {
      ctx.stdout.write(data);
      ctx.stdout.flush();
      return Promise.resolve();
    },
    end: () => Promise.resolve(),
  };
  const limit = o.initTimeout > 0 || o.timeout > 0;
  const source = limit && ctx.stdin.fd !== null && ctx.platform.processes ? ctx.platform.processes.attach(ctx.stdin.fd, "r").source : inputSource(ctx.stdin);
  try {
    return await serveClient(ctx, { source, sink, peer: null }, o);
  } catch (e) {
    if (e instanceof TimedOut) ctx.platform.dieOf?.("SIGALRM");
    throw e;
  }
}

function record(ctx: Context, to: Destination | null, text: BStr): void {
  if (to === "none") return;
  if (to === "syslog") {
    const { processes } = ctx.platform;
    processes?.runSync(["logger", "-t", "git-daemon", "-p", "daemon.info", "--", text], { env: ctx.env, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    return;
  }
  ctx.err(`[${ctx.platform.pid()}] ${text}\n`);
  ctx.stderr.flush();
}
