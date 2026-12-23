import type { HashAlgo, Oid } from "../objects/hash.js";
import { OBJ_OFS_DELTA, OBJ_REF_DELTA } from "../objects/pack.js";
import type { Hasher, InflateResult, Platform } from "../platform/types.js";
import { StreamInflate } from "../platform/zlib/stream.js";
import { putU32, toHex, u32 } from "../util/bytes.js";

/** What went wrong in a pack; the commands word it differently. */
export type PackProblem =
  | { kind: "eof" }
  | { kind: "signature" }
  | { kind: "version"; version: number }
  | { kind: "type"; code: number }
  /** `code` is zlib's return value: 1 too little data, -3 broken data, -5 too much data. */
  | { kind: "inflate"; code: number; detail?: string }
  | { kind: "overflow" }
  | { kind: "bound" }
  | { kind: "size" }
  | { kind: "checksum" };

export class PackStreamError extends Error {
  constructor(
    readonly problem: PackProblem,
    /** Where the entry at fault starts. */
    readonly offset: number,
  ) {
    super(`broken pack: ${problem.kind}`);
  }
}

export interface StreamEntry {
  offset: number;
  code: number;
  /** Size of the inflated entry; of the delta itself for deltas. */
  size: number;
  /** Inflated bytes, or null when they went to `onLarge`. */
  data: Uint8Array | null;
  baseOffset: number;
  baseOid: Oid | null;
  crc: number;
  end: number;
}

export interface StreamHandlers {
  onHeader(count: number): void;
  onEntry(e: StreamEntry): void;
  /** Bytes that belong to the pack, in order. */
  onBytes?(b: Uint8Array): void;
  /** Told of a broken entry; true to leave it out and go on behind it. */
  onBroken?(e: PackStreamError): boolean;
  /** Called instead of keeping the data of huge blobs; the result receives their bytes. */
  onLarge?(code: number, size: number): ((part: Uint8Array) => void) | null;
}

const BIG = 1 << 16;

/** Splits a pack that arrives in arbitrary pieces into its entries, and notices its end. */
export class PackStream {
  done = false;
  /** What followed the pack in the last piece. */
  rest: Uint8Array = new Uint8Array(0);
  checksum: Oid = "";
  count = 0;
  seen = 0;
  /** Bytes of the pack taken in so far. */
  bytes = 0;

  private buf: Uint8Array = new Uint8Array(0);
  /** Pack offset of buf[0]. */
  private base = 0;
  private at = 0;
  private started = false;
  private readonly hasher: Hasher;
  private large: { inflate: StreamInflate; entry: StreamEntry; crc: number; whole: Uint8Array | null; got: number } | null = null;

  constructor(
    private readonly platform: Platform,
    readonly algo: HashAlgo,
    private readonly on: StreamHandlers,
  ) {
    this.hasher = platform.createHash(algo.name);
  }

  push(chunk: Uint8Array): void {
    if (this.done || chunk.length === 0) return;
    if (this.at === this.buf.length) {
      this.base += this.buf.length;
      this.buf = chunk;
    } else {
      const left = this.buf.length - this.at;
      const next = new Uint8Array(left + chunk.length);
      next.set(this.buf.subarray(this.at));
      next.set(chunk, left);
      this.base += this.at;
      this.buf = next;
    }
    this.at = 0;
    while (this.step());
  }

  /** Stand in for a header that somebody else has read already. */
  header(h: { version: number; count: number }): void {
    const b = new Uint8Array(12);
    putU32(b, 0, 0x5041434b);
    putU32(b, 4, h.version);
    putU32(b, 8, h.count);
    this.push(b);
  }

  /** No more input: an unfinished pack is an error. */
  end(): void {
    if (!this.done) throw new PackStreamError({ kind: "eof" }, this.base + this.at);
  }

  private take(n: number): Uint8Array {
    const b = this.buf.subarray(this.at, this.at + n);
    this.at += n;
    this.bytes += n;
    this.on.onBytes?.(b);
    return b;
  }

  private step(): boolean {
    const { buf } = this;
    if (this.large) return this.stepLarge();
    const have = buf.length - this.at;
    if (!this.started) {
      if (have < 12) return false;
      const h = buf.subarray(this.at, this.at + 12);
      if (u32(h, 0) !== 0x5041434b) throw new PackStreamError({ kind: "signature" }, 0);
      const version = u32(h, 4);
      if (version !== 2 && version !== 3) throw new PackStreamError({ kind: "version", version }, 0);
      this.count = u32(h, 8);
      this.hasher.update(this.take(12));
      this.started = true;
      this.on.onHeader(this.count);
      return true;
    }
    if (this.seen === this.count) {
      const { rawsz } = this.algo;
      if (have < rawsz) return false;
      this.checksum = toHex(this.take(rawsz));
      this.done = true;
      this.rest = buf.slice(this.at);
      const sum = this.hasher.digest();
      if (sum !== this.checksum) throw new PackStreamError({ kind: "checksum" }, this.base);
      return false;
    }
    return this.entry();
  }

  private entry(): boolean {
    const { buf, at } = this;
    const n = buf.length;
    const offset = this.base + at;
    let p = at;
    if (p >= n) return false;
    let c = buf[p++]!;
    const code = (c >> 4) & 7;
    let size = c & 15;
    let mul = 16;
    while (c & 0x80) {
      if (p >= n) return false;
      c = buf[p++]!;
      size += (c & 0x7f) * mul;
      mul *= 128;
      if (size > Number.MAX_SAFE_INTEGER) throw new PackStreamError({ kind: "size" }, offset);
    }
    const entry: StreamEntry = { offset, code, size, data: null, baseOffset: 0, baseOid: null, crc: 0, end: 0 };
    if (code === OBJ_OFS_DELTA) {
      if (p >= n) return false;
      c = buf[p++]!;
      let d = c & 0x7f;
      while (c & 0x80) {
        if (p >= n) return false;
        c = buf[p++]!;
        d = (d + 1) * 128 + (c & 0x7f);
        if (d > Number.MAX_SAFE_INTEGER) throw new PackStreamError({ kind: "overflow" }, offset);
      }
      if (d <= 0 || d >= offset) throw new PackStreamError({ kind: "bound" }, offset);
      entry.baseOffset = offset - d;
    } else if (code === OBJ_REF_DELTA) {
      if (p + this.algo.rawsz > n) return false;
      entry.baseOid = toHex(buf, p, p + this.algo.rawsz);
      p += this.algo.rawsz;
    } else if (code === 0 || code > 4) {
      const e = new PackStreamError({ kind: "type", code }, offset);
      if (!this.on.onBroken?.(e)) throw e;
      this.hasher.update(this.take(p - at));
      this.seen++;
      return true;
    }
    const sink = this.on.onLarge?.(code, size) ?? null;
    if (sink || (size > BIG && n - p < size)) {
      this.startLarge(entry, p - at, sink);
      return true;
    }
    let r: InflateResult | null = null;
    try {
      r = this.platform.zlib.inflate(buf.subarray(p), size);
    } catch {
      // Broken, or not all here yet: the slow path tells.
    }
    if (r?.data.length !== size) {
      this.startLarge(entry, p - at, null);
      return true;
    }
    p += r.consumed;
    entry.data = r.data;
    const bytes = this.take(p - at);
    this.hasher.update(bytes);
    entry.crc = this.platform.zlib.crc32(bytes);
    entry.end = offset + bytes.length;
    this.seen++;
    this.on.onEntry(entry);
    return true;
  }

  private startLarge(entry: StreamEntry, headLength: number, sink: ((part: Uint8Array) => void) | null): void {
    const head = this.take(headLength);
    this.hasher.update(head);
    const large = {
      entry,
      crc: this.platform.zlib.crc32(head),
      whole: sink ? null : new Uint8Array(Math.min(entry.size, 1 << 20)),
      got: 0,
      inflate: new StreamInflate((part) => {
        if (large.got + part.length > entry.size) throw new PackStreamError({ kind: "inflate", code: -5 }, entry.offset);
        if (sink) sink(part);
        else {
          let w = large.whole!;
          if (large.got + part.length > w.length) {
            const next = new Uint8Array(Math.min(entry.size, Math.max(w.length * 4, large.got + part.length)));
            next.set(w);
            large.whole = w = next;
          }
          w.set(part, large.got);
        }
        large.got += part.length;
      }),
    };
    this.large = large;
  }

  private stepLarge(): boolean {
    const large = this.large!;
    const { entry, inflate } = large;
    if (this.at >= this.buf.length) return false;
    let used: number;
    try {
      used = inflate.push(this.buf.subarray(this.at));
    } catch (e) {
      const why = e instanceof PackStreamError ? e : new PackStreamError({ kind: "inflate", code: -3, detail: (e as Error).message }, entry.offset);
      if (!this.on.onBroken?.(why)) throw why;
      this.hasher.update(this.take(Math.min(inflate.usedAtError, this.buf.length - this.at)));
      this.large = null;
      this.seen++;
      return true;
    }
    const bytes = this.take(used);
    this.hasher.update(bytes);
    large.crc = this.platform.zlib.crc32(bytes, large.crc);
    if (!inflate.done) return false;
    if (large.got !== entry.size) throw new PackStreamError({ kind: "inflate", code: 1 }, entry.offset);
    entry.data = large.whole;
    entry.crc = large.crc;
    entry.end = this.base + this.at;
    this.large = null;
    this.seen++;
    this.on.onEntry(entry);
    return true;
  }
}
