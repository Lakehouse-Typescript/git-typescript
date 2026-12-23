import { childEnv } from "../cli/main.js";
import type { Context } from "../context.js";
import type { ByteSink, ByteSource, Connection, Listener, Peer } from "../platform/types.js";
import type { Repository } from "../repository.js";
import type { Service } from "../transport/connect.js";
import { PacketReader, PacketWriter } from "../transport/pktline.js";
import { bin, type BStr } from "../util/bytes.js";
import { fatal, GitError, strerror } from "../util/errors.js";
import type { Output } from "../util/io.js";
import { locate, notServed, openFound, type Found } from "./served-repo.js";
import { runService } from "./service.js";
import { limited, streamWire, TimedOut } from "./wire.js";

export type ServiceName = "upload-archive" | "upload-pack" | "receive-pack";

export interface ServiceRule {
  enabled: boolean;
  /** Whether a repository may decide for itself. */
  overridable: boolean;
}

export interface DaemonOptions {
  /** Only what lies in these directories is served; everything when there are none. */
  roots: readonly BStr[];
  strictPaths: boolean;
  basePath: BStr | null;
  /** Look without the base path when there is nothing below it. */
  baseRelaxed: boolean;
  /** Allow ~user, with this directory below the home; may be empty. */
  userPath: BStr | null;
  interpolated: BStr | null;
  exportAll: boolean;
  /** Seconds, 0 for no limit. */
  timeout: number;
  initTimeout: number;
  services: Record<ServiceName, ServiceRule>;
  accessHook: BStr | null;
  /** Tell clients what is wrong exactly. */
  informative: boolean;
  /** Serve every client in a process of its own. */
  spawn: boolean;
  /** `detail` lines are for verbose logs. */
  log(text: BStr, level: "error" | "detail"): void;
}

export const defaultServices = (): DaemonOptions["services"] => ({
  "upload-archive": { enabled: false, overridable: true },
  "upload-pack": { enabled: true, overridable: true },
  "receive-pack": { enabled: false, overridable: true },
});

const SETTING: Record<ServiceName, string> = { "upload-archive": "daemon.uploadarch", "upload-pack": "daemon.uploadpack", "receive-pack": "daemon.receivepack" };

/** Somebody who has connected. */
export interface Client {
  source: ByteSource;
  sink: ByteSink;
  peer: Peer | null;
}

/** What the client asks for, from its first packet. */
interface Request {
  service: ServiceName;
  dir: BStr;
  host: BStr | null;
  port: BStr;
  protocol: BStr | null;
}

/** A refusal; the text goes to clients that may know. */
class Refused extends Error {}

/** Serve one client of the git protocol. The answer is the exit status that a program would have. */
export async function serveClient(ctx: Context, client: Client, o: DaemonOptions): Promise<number> {
  const peer = client.peer;
  const env = { ...ctx.env };
  if (peer) {
    const v6 = peer.address.includes(":");
    env["REMOTE_ADDR"] = v6 ? `[${peer.address}]` : peer.address;
    env["REMOTE_PORT"] = String(peer.port);
  }
  const { REMOTE_ADDR: address, REMOTE_PORT: port } = env;
  if (address !== undefined) o.log(`Connection from ${address}:${port ?? ""}`, "detail");

  const reader = new PacketReader(limited(client.source, o.initTimeout), null);
  const packet = await reader.read();
  const first = packet === null ? null : typeof packet === "string" ? "" : bin(packet);
  if (first === null) throw fatal("the remote end hung up unexpectedly", "PROTOCOL_ERROR");
  const asked = parseRequest(first, o);
  if (!asked) return 255;
  if (asked.protocol !== null) env["GIT_PROTOCOL"] = asked.protocol;
  o.log(`Request ${asked.service} for '${asked.dir}'`, "detail");
  const mine = ctx.derive({ env, stderr: new LogOutput(o), onProgress: null });
  let repo: Repository;
  try {
    repo = await admit(mine, asked, o);
  } catch (e) {
    if (!(e instanceof Refused)) throw e;
    const why = o.informative ? e.message : "access denied or repository not exported";
    await client.sink.write(new PacketWriter(null).line(`ERR ${why}: ${asked.dir}`).take()).catch(() => {});
    return 255;
  }
  const rest = reader.rest();
  return o.spawn ? inChild(repo.ctx, asked.service, rest, client.sink, o) : here(mine, asked.service, repo, rest, client.sink, o);
}

function parseRequest(packet: BStr, o: DaemonOptions): Request | null {
  const [line, ...extra] = packet.split("\0") as [BStr, ...BStr[]];
  const request = line.replace(/\n$/, "");
  let host: BStr | null = null;
  let port = "";
  // An empty argument separates the host from what newer clients add.
  const end = extra.indexOf("");
  const old = end < 0 ? extra : extra.slice(0, end);
  if (old.length > 1 || (old.length === 1 && !/^host=/i.test(old[0]!))) throw fatal("Invalid request");
  if (old.length === 1) {
    const value = old[0]!.slice(5);
    o.log(`Extended attribute "host": ${value}`, "detail");
    const m = /^\[([^\]]*)\](?::(.*))?$/.exec(value) ?? (value.startsWith("[") ? null : /^(.*?)(?::([^:]*))?$/.exec(value));
    if (m) {
      host = harmless(m[1]!).toLowerCase();
      port = harmless(m[2] ?? "");
    }
  }
  const more = end < 0 ? [] : extra.slice(end + 1).filter((s) => s !== "");
  const protocol = more.length ? more.join(":") : null;
  if (protocol !== null) o.log(`Extended attribute "protocol": ${protocol}`, "detail");
  const m = /^git-(upload-archive|upload-pack|receive-pack) ([^]*)$/.exec(request);
  if (!m) {
    o.log(`Protocol error: '${request}'`, "error");
    return null;
  }
  return { service: m[1] as ServiceName, dir: m[2]!, host, port, protocol };
}

/** Names from outside become part of paths, so they must not lead anywhere else. */
const harmless = (name: BStr): BStr => name.replace(/\//g, "").replace(/\.{2,}/g, ".").replace(/^\.|\.$/g, "");

/** The canonical name and the address of the host that the client called, looked up when somebody asks. */
class CalledHost {
  private known: Promise<{ canonical: BStr; address: BStr }> | null = null;
  constructor(
    private readonly ctx: Context,
    readonly name: BStr | null,
  ) {}
  look(): Promise<{ canonical: BStr; address: BStr }> {
    return (this.known ??= (async () => {
      const found = this.name ? await this.ctx.platform.network?.resolve?.(this.name) : null;
      return found ? { canonical: harmless(found.canonical).toLowerCase(), address: found.addresses[0]! } : { canonical: "", address: "" };
    })());
  }
}

/** Find the repository and decide whether this client gets it. */
async function admit(ctx: Context, asked: Request, o: DaemonOptions): Promise<Repository> {
  const { service, dir } = asked;
  const rule = o.services[service];
  if (!rule.enabled && !rule.overridable) {
    o.log(`'${service}': service not enabled.`, "error");
    throw new Refused("service not enabled");
  }
  const host = new CalledHost(ctx, asked.host);
  const found = await find(ctx, asked, host, o);
  if (!found) throw new Refused("no such repository");
  const repo = openFound(ctx, dir, found);
  if (!o.exportAll && !ctx.fs.stat(`${found.gitDir}/git-daemon-export-ok`)) {
    o.log(`'${found.path}': repository not exported.`, "error");
    throw new Refused("repository not exported");
  }
  const allowed = rule.overridable ? (repo.config.bool(SETTING[service]) ?? rule.enabled) : rule.enabled;
  if (!allowed) {
    o.log(`'${service}': service not enabled for '${found.path}'`, "error");
    throw new Refused("service not enabled");
  }
  if (o.accessHook !== null) await askHook(repo.ctx, o.accessHook, asked, found.path, host, o);
  return repo;
}

async function find(ctx: Context, asked: Request, host: CalledHost, o: DaemonOptions): Promise<Found | null> {
  const { dir } = asked;
  const no = (why: BStr): null => {
    o.log(why, "error");
    return null;
  };
  // "..", "." and "//" could be another name of something that is not served.
  if (!/^(\/|~[^/])/.test(dir) || /\/(\.{0,2})\//.test(dir) || /\/\.{1,2}$/.test(dir)) return no(`'${dir}': aliased`);

  let path = dir;
  let relaxed: BStr | null = null;
  if (dir.startsWith("~")) {
    if (o.userPath === null) return no(`'${dir}': User-path not allowed`);
    if (o.userPath !== "") {
      const [, user, rest] = /^([^/]*)([^]*)$/.exec(dir)!;
      o.log(`userpath <${o.userPath}>, request <${dir}>, namlen ${user!.length}, restlen ${rest!.length}, slash <${rest}>`, "detail");
      path = `${user}/${o.userPath}${rest}`;
    }
  } else if (o.interpolated !== null && asked.host !== null) {
    path = await interpolate(o.interpolated, asked, host);
    o.log(`Interpolated dir '${path}'`, "detail");
  } else if (o.basePath !== null) {
    path = o.basePath + dir;
    if (o.baseRelaxed) relaxed = dir;
  }

  let found = locate(ctx, path, o.strictPaths);
  if (!found && relaxed !== null) found = locate(ctx, (path = relaxed), o.strictPaths);
  if (!found) return no(`'${path}' does not appear to be a git repository`);
  if (o.roots.length && !o.roots.some((root) => inside(found.path, root, o.strictPaths))) return no(`'${found.path}': not in directory list`);
  return found;
}

function inside(path: BStr, root: BStr, exactly: boolean): boolean {
  if (exactly) return path === root;
  const base = root.replace(/\/+$/, "");
  return path === base || path.startsWith(`${base}/`);
}

async function interpolate(template: BStr, asked: Request, host: CalledHost): Promise<BStr> {
  const known = /%(CH|IP)/.test(template) ? await host.look() : { canonical: "", address: "" };
  const values: Record<string, BStr> = { H: asked.host!, CH: known.canonical, IP: known.address, P: asked.port, D: asked.dir, "%": "%" };
  return template.replace(/%(CH|IP|H|P|D|%)/g, (_, key: string) => values[key]!);
}

async function askHook(ctx: Context, hook: BStr, asked: Request, path: BStr, host: CalledHost, o: DaemonOptions): Promise<void> {
  const { canonical, address } = await host.look();
  const r = ctx.run([hook, asked.service, path, asked.host ?? "", canonical, address, asked.port], { env: childEnv(ctx), stderr: "ignore" });
  if (r.status === 0) return;
  if (r.error !== undefined) {
    ctx.err(`fatal: cannot exec '${hook}': No such file or directory\n`);
    o.log(`daemon access hook '${hook}' failed to start`, "error");
    throw new Refused("service rejected");
  }
  const says = bin(r.stdout);
  throw new Refused((says.includes("\n") ? says.slice(0, says.indexOf("\n")) : says) || "service rejected");
}

// ---- the services

const programArgs = (service: ServiceName, o: DaemonOptions): BStr[] => (service === "upload-pack" ? [service, "--strict", `--timeout=${o.timeout}`, "."] : [service, "."]);

async function inChild(ctx: Context, service: ServiceName, source: ByteSource, sink: ByteSink, o: DaemonOptions): Promise<number> {
  const env = childEnv(ctx);
  delete env["GIT_DIR"];
  const argv = ["git", ...programArgs(service, o)];
  const t = ctx.traceChild(argv);
  const child = ctx.platform.processes!.spawn(argv, { cwd: ctx.cwd, env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const toChild = pump(source, child.stdin!).then(() => child.stdin!.end()).catch(() => {});
  const complaints = eachChunk(child.stderr!, (b) => ctx.stderr.write(b));
  await pump(child.stdout!, sink).catch(() => child.stdout!.close());
  const { status } = await child.wait();
  t.exit(child.pid, status);
  source.close();
  await Promise.all([toChild, complaints]);
  return status;
}

async function here(ctx: Context, service: ServiceName, repo: Repository, source: ByteSource, sink: ByteSink, o: DaemonOptions): Promise<number> {
  try {
    await runService(ctx, `git-${service}` satisfies Service, repo.gitDir, streamWire(limited(source, o.timeout), sink), { strict: true });
    return 0;
  } catch (e) {
    if (!(e instanceof GitError)) throw e;
    if (e.detail !== null) ctx.err(`error: ${e.detail}\n`);
    ctx.err(`fatal: ${e.message}\n`);
    return 128;
  }
}

async function eachChunk(from: ByteSource, use: (b: Uint8Array) => void | Promise<void>): Promise<void> {
  for (let b = await from.read(); b !== null; b = await from.read()) await use(b);
}
const pump = (from: ByteSource, to: ByteSink): Promise<void> => eachChunk(from, (b) => to.write(b));

/** Turns what a service complains about into log lines. */
class LogOutput implements Output {
  readonly isTTY = false;
  readonly fd = null;
  private line = "";
  constructor(private readonly o: DaemonOptions) {}
  write(data: BStr | Uint8Array): void {
    this.line += typeof data === "string" ? data : bin(data);
    const lines = this.line.split("\n");
    this.line = lines.pop()!;
    for (const l of lines) this.o.log(l, "error");
  }
  flush(): void {
    if (this.line !== "") this.write("\n");
  }
}

// ---- listening

export interface Place {
  /** Every address when empty. */
  hosts: readonly BStr[];
  port: number;
  /** Clients at a time, 0 for no limit. */
  maxClients: number;
}

interface Session {
  address: BStr;
  close(): void;
}

/** Accept clients for as long as the program runs, or until the returned function is called. */
export async function listen(ctx: Context, at: Place, o: DaemonOptions): Promise<() => void> {
  const network = ctx.platform.network;
  if (!network?.listen) throw fatal("this platform cannot accept connections", "UNSUPPORTED");
  const sessions = new Set<Session>();
  const accept = async (c: Connection): Promise<void> => {
    if (at.maxClients > 0 && sessions.size >= at.maxClients) {
      dropOne(sessions);
      await new Promise((resolve) => setTimeout(resolve, 1000));
      if (sessions.size >= at.maxClients) {
        o.log("Too many children, dropping connection", "error");
        return c.close();
      }
    }
    const me: Session = { address: c.peer?.address ?? "", close: () => c.close() };
    sessions.add(me);
    let status = 128;
    try {
      status = await serveClient(ctx, c, o);
      await c.sink.end();
    } catch (e) {
      if (e instanceof TimedOut) return;
      if (e instanceof GitError) ctx.err(`fatal: ${e.message}\n`);
      else if ((e as { code?: string }).code === undefined) throw e;
    } finally {
      sessions.delete(me);
      c.close();
      o.log(`[${ctx.platform.pid()}] Disconnected${status === 0 ? "" : " (with error)"}`, "detail");
    }
  };

  const listeners: Listener[] = [];
  const open = async (host: string | undefined): Promise<void> => {
    try {
      listeners.push(await network.listen!({ host, port: at.port }, (c) => void accept(c)));
    } catch (e) {
      o.log(`Could not bind to ${host ?? "0.0.0.0"}: ${strerror(e)}`, "error");
    }
  };
  for (const host of at.hosts.length ? at.hosts : [null]) {
    const before = listeners.length;
    if (host === null) await open(undefined);
    else {
      const known = at.port > 0 && at.port < 65536;
      const found = !known ? null : network.resolve ? await network.resolve(host) : { addresses: [host] };
      if (!found) o.log(`getaddrinfo() for ${host} failed: ${known ? "Name or service not known" : "Servname not supported for ai_socktype"}`, "error");
      for (const address of found?.addresses ?? []) await open(address);
    }
    if (listeners.length === before) o.log(`unable to allocate any listen sockets for host ${host ?? "(null)"} on port ${at.port}`, "error");
  }
  if (!listeners.length) throw fatal(`unable to allocate any listen sockets on port ${at.port}`);
  return () => {
    for (const l of listeners) l.close();
    for (const s of sessions) s.close();
  };
}

/** Make room by ending the newest client of an address that has several. */
function dropOne(sessions: ReadonlySet<Session>): void {
  const seen = new Set<BStr>();
  let last: Session | null = null;
  for (const s of sessions) {
    if (seen.has(s.address)) last = s;
    seen.add(s.address);
  }
  last?.close();
}
