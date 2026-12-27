import { childEnv } from "../cli/main.js";
import type { Config } from "../config/config.js";
import type { Context, EnvChange } from "../context.js";
import type { ByteSink, ByteSource, ChildProcess, StdioSpec } from "../platform/types.js";
import { LOCAL_ENV } from "../submodule/repo.js";
import type { BStr } from "../util/bytes.js";
import { fatal, isErrno, strerror } from "../util/errors.js";
import { shQuote, splitCommand } from "../util/quote.js";
import { PacketTrace, PacketWriter } from "./pktline.js";
import { requireTransport } from "./allow.js";
import { parseAddress, splitHostPort, type Address } from "./url.js";

/** Reaching the server programs through the ways that need no helper: this machine, ssh, and git://. */

export type Service = "git-upload-pack" | "git-receive-pack" | "git-upload-archive";
export type ProtocolVersion = 0 | 1 | 2;

/** A conversation with a program at the other end. */
export interface Link {
  source: ByteSource;
  sink: ByteSink;
  /** Hang up and wait for the program; its exit status. */
  close(): Promise<number>;
}

export interface ConnectOptions {
  config: Config;
  service: Service;
  /** Command to run instead of the service itself. */
  program?: BStr;
  version: ProtocolVersion;
  family?: 4 | 6 | undefined;
  verbose?: boolean;
  /** Directory that relative paths start from. */
  cwd?: BStr;
  /** Name in packet traces. */
  who: string;
}

/** Protocol to ask for; servers that do not know it answer with an older one. */
export function preferredVersion(ctx: Context, config: Config): ProtocolVersion {
  const v = config.get("protocol.version") ?? (ctx.env["GIT_TEST_PROTOCOL_VERSION"] || "2");
  if (v !== "0" && v !== "1" && v !== "2") throw fatal(`unknown value for config 'protocol.version': ${v}`, "CONFIG_INVALID");
  return Number(v) as ProtocolVersion;
}

export async function connect(ctx: Context, url: BStr, o: ConnectOptions): Promise<Link> {
  const a = parseAddress(url);
  requireTransport(ctx, o.config, a.protocol);
  const program = o.program ?? o.service;
  if (a.protocol === "git") return daemonLink(ctx, a, program, o);
  if (a.protocol === "ssh") {
    const { host, port } = splitHostPort(a.host!, true);
    refuseDash(host, "hostname");
    refuseDash(a.path, "pathname");
    return sshLink(ctx, host, port, `${program} ${shQuote(a.path)}`, o);
  }
  refuseDash(a.path, "pathname");
  if (!ctx.platform.processes && program === o.service) {
    const { serveHere } = await import("../server/service.js");
    return serveHere(o.cwd === undefined ? ctx : ctx.derive({ cwd: o.cwd }), o.service, a.path, o.version);
  }
  const version: EnvChange = o.version > 0 ? { GIT_PROTOCOL: `version=${o.version}` } : {};
  return startProgram(ctx, [`${program} ${shQuote(a.path)}`], { cwd: o.cwd, shell: true, cls: "transport/file", env: { ...FOREIGN, ...version } });
}

/** What describes our repository means nothing at the other end. */
const FOREIGN: EnvChange = Object.fromEntries(LOCAL_ENV.map((k) => [k, undefined]));

/** Nothing that a program could take for an option. */
export function refuseDash(s: BStr, what: string): void {
  if (s.startsWith("-")) throw fatal(`strange ${what} '${s}' blocked`, "INVALID_ARGUMENT");
}

interface StartOptions {
  shell: boolean;
  cls: string;
  env: EnvChange;
  cwd?: BStr | undefined;
  /** Descriptors of ours that the program knows by number. */
  share?: readonly number[];
}

function changed(ctx: Context, env: EnvChange): Record<string, BStr> {
  const out = { ...childEnv(ctx) };
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete out[k];
    else out[k] = v;
  }
  return out;
}

/** Start a program to talk to. */
export async function startProgram(ctx: Context, argv: BStr[], s: StartOptions): Promise<Link> {
  const { processes } = ctx.platform;
  if (!processes) throw fatal(`cannot run ${argv[0]}: this platform has no processes`, "UNSUPPORTED");
  ctx.stdout.flush();
  ctx.stderr.flush();
  const t = ctx.traceChild(argv, { shell: s.shell, cls: s.cls, env: s.env });
  // A helper can receive Ctrl-C as soon as it starts. The clone needs its cleanup handler in place first.
  await ctx.platform.openEars?.();
  const child = processes.spawn(argv, { cwd: s.cwd ?? ctx.cwd, env: changed(ctx, s.env), shell: s.shell, stdin: "pipe", stdout: "pipe", stderr: ctx.stderr.fd === null ? "pipe" : { fd: ctx.stderr.fd }, ...(s.share ? { extra: atTheirPlaces(s.share) } : {}) });
  if (child.pid === -1) {
    const why = await child.wait().then(() => null, (e: unknown) => e);
    throw new StartError(argv[0]!, (why as { code?: string } | null)?.code ?? "ENOENT");
  }
  const errors = child.stderr ? relay(child.stderr, ctx) : Promise.resolve();
  return {
    source: child.stdout!,
    sink: child.stdin!,
    close: async () => {
      await endQuietly(child);
      child.stdout!.close();
      const { status } = await child.wait();
      await errors;
      t.exit(child.pid, status);
      return status;
    },
  };
}

function atTheirPlaces(fds: readonly number[]): StdioSpec[] {
  const out: StdioSpec[] = [];
  for (let fd = 3; fd <= Math.max(...fds); fd++) out.push(fds.includes(fd) ? { fd } : "ignore");
  return out;
}

class StartError extends Error {
  constructor(
    readonly program: BStr,
    readonly code: string,
  ) {
    super(`cannot run ${program}: ${strerror({ code })}`);
  }
}

async function endQuietly(child: ChildProcess): Promise<void> {
  try {
    await child.stdin!.end();
  } catch {
    // The program has gone first.
  }
}

async function relay(from: ByteSource, ctx: Context): Promise<void> {
  for (let b = await from.read(); b !== null; b = await from.read()) ctx.stderr.write(b);
}

// ---- ssh

type SshVariant = "auto" | "ssh" | "simple" | "plink" | "putty" | "tortoiseplink";

async function sshLink(ctx: Context, host: BStr, port: BStr | null, remote: BStr, o: ConnectOptions): Promise<Link> {
  const command = ctx.env["GIT_SSH_COMMAND"] ?? o.config.get("core.sshcommand");
  const program = command ?? ctx.env["GIT_SSH"] ?? "ssh";
  const shell = command !== null;
  let variant = sshVariant(ctx, o.config, shell ? (splitCommand(program)?.[0] ?? program) : program);
  const complain = (e: unknown): never => {
    if (!(e instanceof StartError)) throw e;
    ctx.cannotRun(e.program, e.code);
    throw fatal("unable to fork");
  };
  if (variant === "auto") {
    const probe = sshCall("ssh", program, host, port, o);
    const argv = [probe.argv[0]!, "-G", ...probe.argv.slice(1)];
    const r = await ctx.runOpen(argv, { shell, env: changed(ctx, probe.env), stdin: "ignore", stdout: "ignore", stderr: "ignore", traceAs: { env: probe.env } });
    if (r.error) ctx.cannotRun(program, r.error);
    variant = r.status === 0 ? "ssh" : "simple";
  }
  const call = sshCall(variant, program, host, port, o);
  return startProgram(ctx, [...call.argv, remote], { cwd: o.cwd, shell, cls: "transport/ssh", env: { ...FOREIGN, ...call.env } }).catch(complain);
}

function sshVariant(ctx: Context, config: Config, program: BStr): SshVariant {
  const set = ctx.env["GIT_SSH_VARIANT"] ?? config.get("ssh.variant");
  if (set !== undefined && set !== null) {
    if (set === "auto" || set === "plink" || set === "putty" || set === "tortoiseplink" || set === "simple") {
      if (set !== "auto") return set;
    } else return "ssh";
  }
  const base = program.slice(program.lastIndexOf("/") + 1).toLowerCase().replace(/\.exe$/, "");
  return base === "ssh" || base === "plink" || base === "tortoiseplink" ? base : "auto";
}

function sshCall(variant: SshVariant, program: BStr, host: BStr, port: BStr | null, o: ConnectOptions): { argv: BStr[]; env: EnvChange } {
  const argv = [program];
  const env: EnvChange = {};
  if (variant === "ssh" && o.version > 0) {
    argv.push("-o", "SendEnv=GIT_PROTOCOL");
    env["GIT_PROTOCOL"] = `version=${o.version}`;
  }
  const refuse = (what: string): Error => fatal(`ssh variant 'simple' does not support ${what}`, "UNSUPPORTED");
  if (o.family) {
    if (variant === "simple") throw refuse(`-${o.family}`);
    argv.push(`-${o.family}`);
  }
  if (variant === "tortoiseplink") argv.push("-batch");
  if (port !== null) {
    if (variant === "simple") throw refuse("setting port");
    argv.push(variant === "ssh" ? "-p" : "-P", port);
  }
  argv.push(host);
  return { argv, env };
}

// ---- git://

const DAEMON_PORT = "9418";

async function daemonLink(ctx: Context, a: Address, program: BStr, o: ConnectOptions): Promise<Link> {
  const shown = a.host!;
  const { host, port } = splitHostPort(shown, false);
  if (/\n/.test(shown) || a.path.includes("\n")) throw fatal("newline is forbidden in git:// hosts and repo paths", "INVALID_ARGUMENT");
  const proxy = gitProxy(ctx, o.config, shown);
  let link: Link;
  if (proxy !== null) {
    refuseDash(host, "hostname");
    if (port !== null) refuseDash(port, "port");
    link = await startProgram(ctx, [proxy, host, port ?? DAEMON_PORT], { cwd: o.cwd, shell: false, cls: "?", env: {} }).catch((e: unknown) => {
      if (!(e instanceof StartError)) throw e;
      ctx.cannotRun(e.program, e.code);
      throw fatal(`cannot start proxy ${proxy}`);
    });
  } else link = await dial(ctx, host, port ?? DAEMON_PORT, o);
  const w = new PacketWriter(new PacketTrace(ctx, o.who));
  w.line(`${program} ${a.path}\0host=${ctx.env["GIT_OVERRIDE_VIRTUAL_HOST"] ?? shown}\0${o.version > 0 ? `\0version=${o.version}\0` : ""}`);
  await link.sink.write(w.take()).catch((e: unknown) => {
    // Whoever hangs up at once may have said why.
    if (!isErrno(e, "EPIPE")) throw e;
  });
  return link;
}

/** The program to reach a host through; the first setting that fits it counts. */
function gitProxy(ctx: Context, config: Config, host: BStr): BStr | null {
  let found = ctx.env["GIT_PROXY_COMMAND"] ?? null;
  if (found === null) {
    for (const v of config.list("core.gitproxy")) {
      const at = v.indexOf(" for ");
      const domain = at < 0 ? null : v.slice(at + 5);
      if (domain !== null && host !== domain && !host.endsWith("." + domain)) continue;
      found = at < 0 ? v : v.slice(0, at);
      break;
    }
  }
  return found === "" || found === "none" ? null : found;
}

async function dial(ctx: Context, host: BStr, port: BStr, o: ConnectOptions): Promise<Link> {
  const { network } = ctx.platform;
  if (!network?.tcp) throw fatal("git:// addresses need TCP connections, which this platform does not have", "UNSUPPORTED");
  const note = (s: BStr): void => {
    if (o.verbose) ctx.err(s);
  };
  note(`Looking up ${host} ... `);
  try {
    const c = await network.tcp(host, Number(port), o.family ? { family: o.family } : {});
    note(`done.\nConnecting to ${host} (port ${port}) ... ${c.peer?.address ?? ""} done.\n`);
    return {
      source: c.source,
      sink: c.sink,
      close: () => {
        c.close();
        return Promise.resolve(0);
      },
    };
  } catch (e) {
    const tries = (e as { errors?: { address?: string; code?: string }[] }).errors ?? [e as { address?: string; code?: string }];
    const { code } = tries[0]!;
    if (code === "ENOTFOUND" || code === "EAI_AGAIN" || code === "ERR_SOCKET_BAD_PORT") {
      const why = code === "EAI_AGAIN" ? "Temporary failure in name resolution" : code === "ENOTFOUND" ? "Name or service not known" : "Servname not supported for ai_socktype";
      throw fatal(`unable to look up ${host} (port ${port}) (${why})`, "REMOTE_ERROR");
    }
    note(`done.\nConnecting to ${host} (port ${port}) ... `);
    const list = tries.map((t, i) => `${host}[${i}: ${t.address ?? ""}]: errno=${strerror(t)}\n`).join("");
    throw fatal(`unable to connect to ${host}:\n${list}`, "REMOTE_ERROR");
  }
}
