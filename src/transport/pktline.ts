import type { Context } from "../context.js";
import type { ByteSink, ByteSource } from "../platform/types.js";
import { bin, ByteWriter, concat, EMPTY, type BStr } from "../util/bytes.js";
import { fatal, GitError } from "../util/errors.js";

/** Framing shared by every git protocol: four hex digits of length, then the data. */

/** Largest payload of one packet. */
export const MAX_DATA = 65516;

export type Marker = "flush" | "delim" | "end";
export type Packet = Uint8Array | Marker | null;

const MARKERS: Record<Marker, BStr> = { flush: "0000", delim: "0001", end: "0002" };

/** Shows packets under GIT_TRACE_PACKET, and packs under GIT_TRACE_PACKFILE. */
export class PacketTrace {
  readonly on: boolean;
  private readonly packs: boolean;
  private inPack = false;
  constructor(
    private readonly ctx: Context,
    /** Program shown in front of each packet. */
    readonly who: string,
  ) {
    this.on = ctx.trace.enabled("PACKET");
    this.packs = ctx.trace.enabled("PACKFILE");
  }
  as(who: string): PacketTrace {
    return new PacketTrace(this.ctx, who);
  }
  /** Hides the paths of addresses, which may give access. */
  redacting(): PacketTrace {
    const t = this.as(this.who);
    t.redact = this.ctx.envBool("GIT_TRACE_REDACT", true);
    return t;
  }
  private redact = false;
  show(data: Uint8Array | BStr, out: boolean): void {
    if (!this.on && !this.packs) return;
    const head = typeof data === "string" ? data.slice(0, 5) : bin(data, 0, Math.min(5, data.length));
    if (this.packs && ((this.inPack && head[0] === "\x01") || head.startsWith("PACK") || head.startsWith("\x01PACK"))) {
      this.inPack = true;
      const s = typeof data === "string" ? data : bin(data);
      this.ctx.trace.raw("PACKFILE", s[0] === "\x01" ? s.slice(1) : s);
    }
    if (!this.on) return;
    let text: BStr;
    if (head.startsWith("PACK") || head.startsWith("\x01PACK")) {
      text = "PACK ...";
      this.quiet = true;
    } else {
      if (this.quiet && head[0] === "\x01") return;
      const s = typeof data === "string" ? data : bin(data);
      text = s.replace(/\n$/, "").replace(/[^\x20-\x7e]/g, (c) => (c === "\n" ? "\n" : "\\" + c.charCodeAt(0).toString(8)));
      if (this.redact) text = text.replace(/^((?:\\1)?[0-9a-f]+ [^:/ ]*:\/\/[^/]*\/).*/s, "$1<redacted>");
    }
    this.ctx.trace.log("PACKET", `packet: ${this.who.padStart(12)}${out ? ">" : "<"} ${text}`, "pkt-line.ts:1");
  }
  /** Pack data goes on over many packets; only its start is worth showing. */
  private quiet = false;
}

function lengthOf(b: Uint8Array, at: number): number {
  let n = 0;
  for (let i = at; i < at + 4; i++) {
    const c = b[i]!;
    const v = c >= 48 && c <= 57 ? c - 48 : c >= 97 && c <= 102 ? c - 87 : c >= 65 && c <= 70 ? c - 55 : -1;
    if (v < 0) return -1;
    n = n * 16 + v;
  }
  return n;
}

export class PacketReader {
  private buf: Uint8Array = EMPTY;
  private at = 0;
  private ended = false;
  private held: Packet | undefined = undefined;
  /** Fail with the peer's words when it sends an ERR packet. */
  errPackets = true;
  /** Set when each packet starts with the number of its band: hears what is meant for the user. */
  voice: { write(data: Uint8Array): void; last(data: Uint8Array): void } | null = null;
  constructor(
    readonly source: ByteSource,
    public trace: PacketTrace | null = null,
  ) {}

  private async fill(want: number): Promise<boolean> {
    if (this.buf.length - this.at >= want) return true;
    const parts: Uint8Array[] = [this.buf.subarray(this.at)];
    let have = this.buf.length - this.at;
    while (have < want && !this.ended) {
      const c = await this.source.read();
      if (c === null) this.ended = true;
      else if (c.length) {
        parts.push(c);
        have += c.length;
      }
    }
    this.buf = parts.length === 2 && parts[0]!.length === 0 ? parts[1]! : concat(parts);
    this.at = 0;
    return have >= want;
  }

  /** Next packet; null at the end of the stream. */
  async read(): Promise<Packet> {
    if (this.held !== undefined) {
      const h = this.held;
      this.held = undefined;
      return h;
    }
    for (;;) {
      const p = await this.next();
      if (!this.voice || p === null || typeof p === "string") return p;
      const data = p.subarray(1);
      if (p[0] === 1) return data;
      if (p[0] === 2) this.voice.write(data);
      else if (p[0] === 3) {
        this.voice.last(data);
        throw new GitError("REMOTE_ERROR", "remote error");
      } else throw new GitError("PROTOCOL_ERROR", p.length ? `protocol error: bad band #${p[0]}` : "protocol error: missing sideband designator");
    }
  }
  private async next(): Promise<Packet> {
    if (!(await this.fill(4))) {
      if (this.buf.length === this.at) return null;
      throw hungUp();
    }
    const n = lengthOf(this.buf, this.at);
    if (n < 0) {
      throw new GitError("PROTOCOL_ERROR", `protocol error: bad line length character: ${bin(this.buf, this.at, this.at + 4)}`);
    }
    if (n < 3) {
      this.at += 4;
      const m: Marker = n === 0 ? "flush" : n === 1 ? "delim" : "end";
      this.trace?.show(MARKERS[m], false);
      return m;
    }
    if (n === 3 || n >= 65524) throw new GitError("PROTOCOL_ERROR", `protocol error: bad line length ${n === 3 ? n : n - 4}`);
    if (!(await this.fill(n))) throw hungUp();
    const data = this.buf.subarray(this.at + 4, this.at + n);
    this.at += n;
    this.trace?.show(data, false);
    if (this.errPackets && data.length > 4 && data[0] === 69 && data[1] === 82 && data[2] === 82 && data[3] === 32) {
      throw new GitError("REMOTE_ERROR", `remote error: ${bin(data, 4).replace(/\n$/, "")}`);
    }
    return data;
  }
  async peek(): Promise<Packet> {
    if (this.held === undefined) this.held = await this.read();
    return this.held;
  }
  /** Next packet as text without its newline, or the name of a marker. */
  async line(): Promise<{ text: BStr | null; mark: Marker | "eof" | null }> {
    const p = await this.read();
    if (p === null) return { text: null, mark: "eof" };
    if (typeof p === "string") return { text: null, mark: p };
    const end = p.length && p[p.length - 1] === 10 ? p.length - 1 : p.length;
    return { text: bin(p, 0, end), mark: null };
  }
  /** What follows the packets, unframed. */
  rest(): ByteSource {
    return {
      read: async () => {
        if (this.at < this.buf.length) {
          const b = this.buf.subarray(this.at);
          this.at = this.buf.length;
          return b;
        }
        if (this.ended) return null;
        const c = await this.source.read();
        if (c === null) this.ended = true;
        return c;
      },
      close: () => this.source.close(),
    };
  }
  close(): void {
    this.source.close();
  }
}

export function noSubservice(service: BStr): GitError {
  return new GitError("REMOTE_ERROR", `can't connect to subservice ${service}`);
}

export function hungUp(): GitError {
  return new GitError("PROTOCOL_ERROR", "the remote end hung up unexpectedly");
}

const HEX4 = (n: number): BStr => n.toString(16).padStart(4, "0");

export function pkt(data: BStr): BStr {
  return HEX4(data.length + 4) + data;
}

/** Collects packets of one message. */
export class PacketWriter {
  private w = new ByteWriter(4096);
  constructor(public trace: PacketTrace | null = null) {}
  get size(): number {
    return this.w.length;
  }
  line(s: BStr): this {
    if (s.length > MAX_DATA) throw fatal("packet write failed - data exceeds max packet size");
    this.trace?.show(s, true);
    this.w.str(HEX4(s.length + 4)).str(s);
    return this;
  }
  data(b: Uint8Array): this {
    this.trace?.show(b, true);
    this.w.str(HEX4(b.length + 4)).bytes(b);
    return this;
  }
  mark(m: Marker): this {
    this.trace?.show(MARKERS[m], true);
    this.w.str(MARKERS[m]);
    return this;
  }
  flush(): this {
    return this.mark("flush");
  }
  raw(b: Uint8Array): this {
    this.w.bytes(b);
    return this;
  }
  /** Everything written so far; the writer starts over. */
  take(): Uint8Array {
    const out = this.w.done();
    this.w = new ByteWriter(4096);
    return out;
  }
}

/** Split `data` over packets of one band. */
export function sideband(band: number, data: Uint8Array, max = 65520, trace: PacketTrace | null = null): Uint8Array {
  const room = max - 5;
  const count = Math.max(1, Math.ceil(data.length / room));
  const w = new ByteWriter(data.length + count * 5);
  for (let at = 0; at < data.length; at += room) {
    const part = data.subarray(at, at + room);
    if (trace?.on && at === 0) trace.show(concat([Uint8Array.of(band), part]), true);
    w.str(HEX4(part.length + 5)).byte(band).bytes(part);
  }
  return w.done();
}

/** Read a whole source. */
export async function drain(s: ByteSource): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  for (let c = await s.read(); c !== null; c = await s.read()) parts.push(c.slice());
  return parts.length ? concat(parts) : EMPTY;
}

export function sourceFrom(data: Uint8Array): ByteSource {
  let done = false;
  return {
    read: () => {
      if (done || !data.length) return Promise.resolve(null);
      done = true;
      return Promise.resolve(data);
    },
    close() {},
  };
}

/** A sink that remembers what it was given. */
export class MemorySink implements ByteSink {
  readonly parts: Uint8Array[] = [];
  write(data: Uint8Array): Promise<void> {
    this.parts.push(data);
    return Promise.resolve();
  }
  end(): Promise<void> {
    return Promise.resolve();
  }
  bytes(): Uint8Array {
    return this.parts.length ? concat(this.parts) : EMPTY;
  }
}
