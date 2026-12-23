import type { Context } from "../context.js";
import { HttpClient, HttpFailure, type Answer, type ClientOptions } from "../http/client.js";
import type { ByteSink, ByteSource } from "../platform/types.js";
import { reencode } from "../worktree/convert.js";
import { EMPTY, unbin, type BStr } from "../util/bytes.js";
import { fatal, GitError } from "../util/errors.js";
import { transportAllowed } from "./allow.js";
import type { Party } from "./capability.js";
import type { Channel } from "./channel.js";
import type { Service } from "./connect.js";
import { drain, hungUp, PacketReader, sourceFrom, type PacketTrace } from "./pktline.js";
import { readGreeting } from "./remote-refs.js";
import { anonymizeUrl } from "./url.js";

/** Requests above this size are worth packing. */
const SMALL = 1024;
const FLUSH = unbin("0000");
const MAX_PACKET = 65520;

export interface HttpOptions extends ClientOptions {
  verbose?: number;
  quiet?: boolean;
}

/** What a web server says about a repository when asked for a service. */
export interface Discovery {
  /** The server runs a program for us; otherwise there are only files to fetch. */
  smart: boolean;
  /** The announcement of the program, or the list of refs. */
  body: Uint8Array;
}

/** A repository on a web server. */
export class HttpRemote {
  readonly ctx: Context;
  readonly client: HttpClient;
  /** Ends in a slash; changes when the server sends us elsewhere. */
  base: BStr;
  private readonly known = new Map<string, Discovery>();

  constructor(
    by: Party,
    readonly url: BStr,
    readonly o: HttpOptions,
  ) {
    this.ctx = by.ctx;
    this.base = url.endsWith("/") ? url : `${url}/`;
    const allowed = (scheme: BStr): boolean => transportAllowed(by.ctx, by.config, scheme, false);
    this.client = new HttpClient(by.ctx, by.config, url, { ...o, allowed });
  }

  get shown(): BStr {
    return anonymizeUrl(this.base);
  }

  /** Ask for the refs in a way that lets servers without a program answer with a file. */
  async discover(service: Service, version: number): Promise<Discovery> {
    const had = this.known.get(service);
    if (had) return had;
    const { ctx } = this;
    // Servers that hold only files can be told apart by asking for nothing but the file.
    const path = ctx.envBool("GIT_SMART_HTTP", true) ? `info/refs${this.base.includes("?") ? "&" : "?"}service=${service}` : "info/refs";
    const asked = this.base + path;
    let answer: Answer;
    let body: Uint8Array;
    try {
      answer = await this.client.ask({
        url: asked,
        base: this.base.length,
        headers: [["Pragma", "no-cache"], ...(version > 0 ? [["Git-Protocol", `version=${version}`] as const] : [])],
        initial: true,
        retry: true,
      });
      body = await drain(answer.body);
    } catch (e) {
      throw this.unreachable(e);
    }
    if (answer.url !== asked) {
      if (!answer.url.endsWith(path)) throw fatal(`unable to update url base from redirection:\n  asked for: ${asked}\n   redirect: ${answer.url}`, "REMOTE_ERROR");
      this.base = answer.url.slice(0, -path.length);
      if (!this.o.quiet) ctx.warning(`redirecting to ${anonymizeUrl(this.base)}`);
    }
    const smart = answer.header("content-type")?.toLowerCase() === `application/x-${service}-advertisement`;
    const found = smart ? { smart, body: await announcement(body, service) } : { smart, body };
    this.known.set(service, found);
    return found;
  }

  /** Say in words why there is no repository to talk to. */
  unreachable(e: unknown): unknown {
    if (!(e instanceof HttpFailure)) return e;
    const { ctx, shown } = this;
    const said = e.said.replace(/^[\r\n]+|[\r\n]+$/g, "");
    if (said !== "") for (const line of (reencode(said, e.charset, "UTF-8") ?? said).split("\n")) ctx.err(`remote: ${line}\n`);
    switch (e.why) {
      case "missing": return fatal(`repository '${shown}' not found`, "NOT_FOUND");
      case "login": return fatal(`Authentication failed for '${shown}'`, "AUTH_REQUIRED");
      case "busy": return fatal(`rate limited by '${shown}', please try again later`, "REMOTE_ERROR");
      case null: return fatal(`unable to access '${shown}': ${e.message}`, "REMOTE_ERROR");
    }
  }
  close(): void {
    this.client.close();
  }
}

/** The version of the protocol that a program announces; 0 for servers without one. */
export async function versionOf(found: Discovery): Promise<number> {
  return found.smart ? (await readGreeting(new PacketReader(sourceFrom(found.body)))).version : 0;
}

/** Skip the header that tells smart servers from others. */
async function announcement(body: Uint8Array, service: Service): Promise<Uint8Array> {
  const reader = new PacketReader(sourceFrom(body));
  const { text, mark } = await reader.line();
  if (mark === "eof") throw hungUp();
  if (text === null) throw fatal("invalid server response; expected service, got flush packet", "PROTOCOL_ERROR");
  if (text === "version 2") return body;
  if (text !== `# service=${service}`) throw fatal(`invalid server response; got '${text}'`, "PROTOCOL_ERROR");
  for (;;) {
    const l = await reader.line();
    if (l.mark === "eof") throw hungUp();
    if (l.text === null) break;
  }
  return drain(reader.rest());
}

/** Requests as posts, each with an answer of its own. */
export class HttpChannel implements Channel {
  readonly stateless = true;
  reader: PacketReader;
  private failed = false;
  /** Something came back for a request. */
  answered = false;

  constructor(
    private readonly at: HttpRemote,
    private readonly service: Service,
    /** What to ask the server for. */
    private readonly wanted: number,
    greeting: Uint8Array,
    private trace: PacketTrace | null,
  ) {
    this.reader = new PacketReader(sourceFrom(greeting), trace);
  }
  private version = 0;
  /** The version that the server agreed to, and how to trace from now on. */
  speak(version: number, trace: PacketTrace | null): void {
    this.version = version;
    this.trace = trace;
    this.reader.trace = trace;
  }

  async send(request: Uint8Array): Promise<void> {
    this.hear(request.length > this.room ? await this.stream(() => sourceFrom(request)) : await this.whole(request));
  }

  /** Longer requests are sent while they are made. The buffer must have place for one more packet. */
  private get room(): number {
    return this.at.client.settings.postBuffer - MAX_PACKET;
  }

  open(): Promise<ByteSink> {
    const { room } = this;
    const parts: Uint8Array[] = [];
    let size = 0;
    let pipe: Pipe | null = null;
    let answer: Promise<ByteSource> | null = null;
    return Promise.resolve({
      write: async (data) => {
        if (pipe) return pipe.write(data);
        parts.push(data.slice());
        size += data.length;
        if (size <= room) return;
        const p = (pipe = new Pipe(parts));
        answer = this.stream(() => p).finally(() => p.drop());
        return Promise.resolve();
      },
      end: async () => {
        pipe?.end();
        const whole = new Uint8Array(pipe ? 0 : size);
        if (!pipe) parts.reduce((at, p) => (whole.set(p, at), at + p.length), 0);
        this.hear(await (answer ?? this.whole(whole)));
      },
    });
  }

  private hear(answer: ByteSource): void {
    this.reader = new PacketReader(this.version === 2 ? new PacketGuard(this.at.ctx, answer) : answer, this.trace);
  }

  private async whole(request: Uint8Array): Promise<ByteSource> {
    const { ctx } = this.at;
    let body = request;
    if (this.service !== "git-receive-pack" && request.length > SMALL) body = ctx.platform.zlib.gzip(request);
    this.tell(body === request ? `${request.length} bytes` : `gzip ${request.length} to ${body.length} bytes`);
    return this.post(body, body !== request);
  }

  /** Send a request while it is still being made. */
  private async stream(body: () => ByteSource): Promise<ByteSource> {
    // It cannot be sent twice, so find out with a small one whether we have to log in.
    const probe = await this.post(FLUSH, false);
    if (this.failed) return probe;
    await drain(probe);
    this.tell("chunked");
    return this.post(body, false);
  }

  private tell(size: string): void {
    if ((this.at.o.verbose ?? 0) > 0) this.at.ctx.err(`POST ${this.service} (${size})\n`);
  }

  /** Read what is left of the last answer; its connection is free for the next request only then. */
  private unread: (() => Promise<void>) | null = null;

  private async post(body: Uint8Array | (() => ByteSource), packed: boolean): Promise<ByteSource> {
    const { service, wanted, at } = this;
    await this.unread?.();
    this.unread = null;
    try {
      const a = await at.client.ask({
        url: at.base + service,
        base: at.base.length,
        headers: [
          ["Content-Type", `application/x-${service}-request`],
          ["Accept", `application/x-${service}-result`],
          ...(wanted > 0 ? [["Git-Protocol", `version=${wanted}`] as const] : []),
          ...(packed ? [["Content-Encoding", "gzip"] as const] : []),
        ],
        body,
        plain: body === FLUSH,
        retry: service !== "git-receive-pack" && body instanceof Uint8Array,
      });
      let more = true;
      const read = async (): Promise<Uint8Array | null> => {
        const c = await a.body.read().catch((e: unknown) => this.lost(e));
        this.answered ||= c !== null;
        more = c !== null;
        return c;
      };
      this.unread = async () => {
        while (more) more = (await a.body.read().catch(() => null)) !== null;
      };
      return { read, close: () => a.body.close() };
    } catch (e) {
      this.lost(e);
      return sourceFrom(EMPTY);
    }
  }

  /** What a program between us and the server would say; for us the answer just ends. */
  private lost(e: unknown): null {
    this.failed = true;
    const { ctx } = this.at;
    if (e instanceof HttpFailure) ctx.error(`RPC failed; ${e.status >= 300 ? `HTTP ${e.status} ` : ""}curl ${e.code} ${e.message}`);
    else if (e instanceof GitError) ctx.report("fatal: ", e.message);
    else throw e;
    return null;
  }

  finish(): Promise<void> {
    return Promise.resolve();
  }
  close(): Promise<number> {
    this.reader.close();
    return Promise.resolve(this.failed ? 1 : 0);
  }
}

/** Hands on what is written once somebody reads it. */
class Pipe implements ByteSource {
  private ended = false;
  private dropped = false;
  private readonly waiting: (() => void)[] = [];
  private wake: (() => void) | null = null;
  constructor(private readonly parts: Uint8Array[]) {}

  write(data: Uint8Array): Promise<void> {
    if (this.dropped) return Promise.resolve();
    this.parts.push(data.slice());
    this.wake?.();
    return new Promise((resolve) => this.waiting.push(resolve));
  }
  end(): void {
    this.ended = true;
    this.wake?.();
  }
  /** Nobody is going to read any more. */
  drop(): void {
    this.dropped = true;
    this.release();
  }
  private release(): void {
    for (const f of this.waiting.splice(0)) f();
  }
  async read(): Promise<Uint8Array | null> {
    for (;;) {
      const next = this.parts.shift();
      if (next) {
        if (!this.parts.length) this.release();
        return next;
      }
      if (this.ended) return null;
      await new Promise<void>((resolve) => (this.wake = resolve));
      this.wake = null;
    }
  }
  close(): void {
    this.drop();
  }
}

/** Passes packets on and complains when an answer ends in the middle of one. */
class PacketGuard implements ByteSource {
  private head = "";
  private left = 0;
  private broken = false;
  constructor(
    private readonly ctx: Context,
    private readonly from: ByteSource,
  ) {}

  async read(): Promise<Uint8Array | null> {
    if (this.broken) return null;
    const c = await this.from.read();
    if (c === null) {
      if (this.head !== "") this.ctx.error(`${this.head.length} bytes of length header were received`);
      if (this.left > 0) this.ctx.error(`${this.left} bytes of body are still expected`);
      return null;
    }
    for (let at = 0; at < c.length; ) {
      if (this.left > 0) {
        const n = Math.min(this.left, c.length - at);
        this.left -= n;
        at += n;
        continue;
      }
      this.head += String.fromCharCode(c[at++]!);
      if (this.head.length < 4) continue;
      const n = /^[0-9a-fA-F]{4}$/.test(this.head) ? parseInt(this.head, 16) : -1;
      if (n < 0) return this.stop(`remote-curl: bad line length character: ${this.head}`);
      if (n === 2) return this.stop("remote-curl: unexpected response end packet");
      this.head = "";
      this.left = Math.max(0, n - 4);
    }
    return c;
  }
  private stop(why: BStr): null {
    this.broken = true;
    this.ctx.report("fatal: ", why);
    return null;
  }
  close(): void {
    this.from.close();
  }
}

