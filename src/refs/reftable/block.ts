import { bin, ByteWriter, u16, type BStr } from "../../util/bytes.js";
import { StorageError } from "../backend.js";

/** Blocks of a reftable: sorted records whose keys share their beginnings, with a table of places to start reading. */

/** "r" refs, "g" logs, "o" objects, "i" index of any of these. */
export type BlockType = "r" | "g" | "o" | "i";

const MAX_RESTARTS = 65535;
/** Type and length. */
const HEAD_SIZE = 4;

export const damaged = (): StorageError => new StorageError("REF_INVALID", "corrupt reftable file");

const u24 = (b: Uint8Array, at: number): number => (b[at]! << 16) | (b[at + 1]! << 8) | b[at + 2]!;

function sharedLength(a: BStr, b: BStr): number {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  return i;
}

export class BlockWriter {
  private readonly records = new ByteWriter();
  private readonly restarts: number[] = [];
  private count = 0;
  lastKey: BStr = "";

  constructor(
    readonly type: BlockType,
    /** Most bytes the block may take, uncompressed. */
    private readonly size: number,
    private readonly interval: number,
    /** Bytes that come before this block in the same piece of the file: the header of the table. */
    private readonly before: number,
  ) {}

  get empty(): boolean {
    return this.count === 0;
  }

  /** False when there is no room left. `kind` takes three bits. */
  add(key: BStr, kind: number, value: Uint8Array): boolean {
    let shared = this.count % this.interval === 0 ? 0 : sharedLength(this.lastKey, key);
    const restart = shared === 0 && this.restarts.length < MAX_RESTARTS;
    if (!restart) shared = sharedLength(this.lastKey, key);
    const head = new ByteWriter(16).varint(shared).varint((key.length - shared) * 8 + kind).view();
    const at = this.before + HEAD_SIZE + this.records.length;
    const more = head.length + key.length - shared + value.length;
    if (at + more + 3 * (this.restarts.length + (restart ? 1 : 0)) + 2 > this.size) return false;
    if (restart) this.restarts.push(at);
    this.records.bytes(head).str(key.slice(shared)).bytes(value);
    this.lastKey = key;
    this.count++;
    return true;
  }

  /** The whole block, or null when nothing was added. */
  finish(): Uint8Array {
    const w = new ByteWriter(HEAD_SIZE + this.records.length + 3 * this.restarts.length + 2);
    const length = this.before + HEAD_SIZE + this.records.length + 3 * this.restarts.length + 2;
    w.str(this.type).byte(length >>> 16).u16(length & 0xffff);
    w.bytes(this.records.view());
    for (const r of this.restarts) w.byte(r >>> 16).u16(r & 0xffff);
    return w.u16(this.restarts.length).done();
  }
}

/** Reads the values of records. */
export class Cursor {
  constructor(
    readonly data: Uint8Array,
    public at: number,
    private readonly end: number,
  ) {}

  get done(): boolean {
    return this.at >= this.end;
  }
  take(n: number): number {
    const { at } = this;
    if (at + n > this.end) throw damaged();
    this.at += n;
    return at;
  }
  varint(): number {
    let c = this.data[this.take(1)]!;
    let n = c & 0x7f;
    while (c & 0x80) {
      c = this.data[this.take(1)]!;
      n = (n + 1) * 128 + (c & 0x7f);
    }
    return n;
  }
  text(n: number): BStr {
    const at = this.take(n);
    return bin(this.data, at, at + n);
  }
}

export class Block {
  readonly type: BlockType;
  /** Where the records end and the table of restarts begins. */
  private readonly end: number;
  private readonly restarts: number;

  /** `data` starts at the header of the table for its first block, else at the block; `start` is where the block begins in it. */
  constructor(
    readonly data: Uint8Array,
    private readonly start: number,
    readonly length: number,
  ) {
    this.type = String.fromCharCode(data[start]!) as BlockType;
    if (length > data.length || length < start + HEAD_SIZE + 2) throw damaged();
    this.restarts = u16(data, length - 2);
    this.end = length - 2 - 3 * this.restarts;
    if (this.restarts === 0 || this.end < start + HEAD_SIZE) throw damaged();
  }

  private restart(i: number): number {
    const at = u24(this.data, this.end + 3 * i);
    if (at < this.start + HEAD_SIZE || at >= this.end) throw damaged();
    return at;
  }

  /** The key of a record that does not depend on the one before. */
  private wholeKey(at: number): BStr {
    const c = new Cursor(this.data, at, this.end);
    if (c.varint() !== 0) throw damaged();
    return c.text(c.varint() >>> 3);
  }

  /** Records from the first one that is not before `from`. `skip` reads over a value. */
  read(from: BStr, skip: SkipValue): BlockReader {
    let lo = 0;
    let hi = this.restarts;
    if (from !== "") {
      while (hi - lo > 1) {
        const mid = (lo + hi) >>> 1;
        if (this.wholeKey(this.restart(mid)) <= from) lo = mid;
        else hi = mid;
      }
    }
    return new BlockReader(new Cursor(this.data, this.restart(lo), this.end), from, skip);
  }
}

export type SkipValue = (value: Cursor, kind: number) => void;

/** Steps through the records of a block. */
export class BlockReader {
  key: BStr = "";
  kind = 0;
  /** Where the value starts. */
  private valueAt = 0;
  private unread = false;
  constructor(
    private readonly cursor: Cursor,
    private readonly from: BStr,
    private readonly skip: SkipValue,
  ) {}

  /** To be read once at most. */
  get value(): Cursor {
    this.unread = false;
    return this.cursor;
  }
  /** The bytes of the value. */
  get rawValue(): Uint8Array {
    const c = this.cursor;
    if (this.unread) this.skip(this.value, this.kind);
    return c.data.subarray(this.valueAt, c.at);
  }

  next(): boolean {
    const c = this.cursor;
    for (;;) {
      if (this.unread) this.skip(this.value, this.kind);
      if (c.done) return false;
      const shared = c.varint();
      const n = c.varint();
      if (shared > this.key.length) throw damaged();
      this.key = this.key.slice(0, shared) + c.text(Math.floor(n / 8));
      this.kind = n & 7;
      this.valueAt = c.at;
      this.unread = true;
      if (this.key >= this.from) return true;
    }
  }
}
