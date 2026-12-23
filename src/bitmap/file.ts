import type { ObjectType, Oid } from "../objects/hash.js";
import { toHex, u16, u32, u64 } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { Bits } from "./bits.js";
import { packBits, readEwah, unpackBits, unpackInto, type Ewah } from "./ewah.js";
import { PseudoMerges } from "./pseudo-merge-file.js";
import type { BitSource } from "./source.js";

export const FULL_DAG = 0x1;
export const HASH_CACHE = 0x4;
export const LOOKUP_TABLE = 0x10;
export const PSEUDO_MERGES = 0x20;
export const MAX_XOR = 160;
export const TYPE_ORDER: readonly ObjectType[] = ["commit", "tree", "blob", "tag"];
const NO_ROW = 0xffffffff;
const SIGNATURE = 0x4249544d;

interface Entry {
  bits: Ewah;
  /** The one that `bits` differs from, or -1. */
  base: number;
}

/** One .bitmap file: what can be reached from selected commits. */
export class BitmapFile {
  readonly flags: number;
  /** Commits with a bitmap. */
  readonly count: number;
  readonly checksum: Oid;
  readonly types: Record<ObjectType, Ewah>;
  readonly merges: PseudoMerges | null = null;
  private readonly entries: Entry[] = [];
  private readonly byRow = new Map<number, number>();
  private readonly done = new Map<number, Bits>();
  /** Where the table of entries starts, when there is one. */
  private readonly table: number = -1;
  private readonly hashes: number = -1;
  private readonly end: number;
  /** What is odd about the file without making it useless. */
  readonly oddities: string[] = [];

  /**
   * `source` is what the bits stand for, `first` the number of objects in layers below.
   * Throws a GitError that tells what is wrong with the file.
   */
  constructor(
    readonly data: Uint8Array,
    readonly source: BitSource,
    readonly first: number,
    rawsz: number,
  ) {
    const bad = (why: string): Error => fatal(why, "OBJECT_CORRUPT");
    const header = 12 + rawsz;
    if (data.length < header + rawsz) throw bad("corrupted bitmap index (too small)");
    if (u32(data, 0) !== SIGNATURE) throw bad("corrupted bitmap index file (wrong header)");
    const version = u16(data, 4);
    if (version !== 1) throw bad(`unsupported version '${version}' for bitmap index file`);
    this.flags = u16(data, 6);
    this.count = u32(data, 8);
    this.checksum = toHex(data.subarray(12, header));
    if (!(this.flags & FULL_DAG)) throw bad("unsupported options for bitmap index file (it has to cover the full history)");

    let end = data.length - rawsz;
    const take = (size: number, what: string): number => {
      if (size > end - header) throw bad(`corrupted bitmap index file (too short to fit ${what})`);
      return (end -= size);
    };
    if (this.flags & HASH_CACHE) this.hashes = take((source.count - first) * 4, "hash cache");
    if (this.flags & LOOKUP_TABLE) this.table = take(this.count * 16, "lookup table");
    if (this.flags & PSEUDO_MERGES) {
      this.merges = PseudoMerges.read(data, end, source.count);
      if (!this.merges) throw bad("corrupted bitmap index file (too short to fit pseudo-merge table)");
      end = this.merges.start;
    }
    // Bitmaps are read up to the end of the file; what does not fit is found there.
    this.end = end = data.length;

    let at = header;
    const next = (): Ewah => {
      const r = readEwah(data, at, end, source.count);
      at = r.next;
      return r.ewah;
    };
    this.types = { commit: next(), tree: next(), blob: next(), tag: next() };
    if (this.table < 0) this.readEntries(at);
  }

  private readEntries(from: number): void {
    const { data, end, source, entries, byRow } = this;
    let at = from;
    for (let i = 0; i < this.count; i++) {
      if (at + 6 > end) throw fatal(`corrupt ewah bitmap: truncated header for entry ${i}`, "OBJECT_CORRUPT");
      const row = u32(data, at);
      if (row >= source.count) throw fatal(`corrupt ewah bitmap: commit index ${row} out of range`, "OBJECT_CORRUPT");
      const back = data[at + 4]!;
      const { ewah, next } = readEwah(data, at + 6, end, source.count);
      if (back > MAX_XOR || back > i) throw fatal("corrupted bitmap pack index", "OBJECT_CORRUPT");
      entries.push({ bits: ewah, base: back === 0 ? -1 : i - back });
      if (byRow.has(row)) this.oddities.push(`duplicate entry in bitmap index: '${source.oid(source.bitOfRow(row))}'`);
      else byRow.set(row, i);
      at = next;
    }
  }

  // ---- entries by row of a table

  private tableRow(i: number): { row: number; offset: number; base: number } {
    const at = this.table + i * 16;
    return { row: u32(this.data, at), offset: u64(this.data, at + 4), base: u32(this.data, at + 12) };
  }
  private search(row: number): number {
    let lo = 0;
    let hi = this.count;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (u32(this.data, this.table + mid * 16) < row) lo = mid + 1;
      else hi = mid;
    }
    return lo < this.count && u32(this.data, this.table + lo * 16) === row ? lo : -1;
  }
  private entry(i: number): Entry {
    if (this.table < 0) return this.entries[i]!;
    const { offset, base } = this.tableRow(i);
    if (offset + 6 > this.end) throw fatal("corrupt bitmap lookup table: triplet position out of index", "OBJECT_CORRUPT");
    if (base !== NO_ROW && base >= this.count) throw fatal("corrupt bitmap lookup table: xor position out of index", "OBJECT_CORRUPT");
    return { bits: readEwah(this.data, offset + 6, this.end, this.source.count).ewah, base: base === NO_ROW ? -1 : base };
  }

  private position(oid: Oid): number {
    const bit = this.source.find(oid);
    if (bit < 0) return -1;
    const row = this.source.row(bit);
    return this.table < 0 ? (this.byRow.get(row) ?? -1) : this.search(row);
  }
  has(oid: Oid): boolean {
    return this.position(oid) >= 0;
  }
  /** Everything a commit leads to, itself included; not to be changed. Null when it has no bitmap. */
  get(oid: Oid): Bits | null {
    const i = this.position(oid);
    return i < 0 ? null : this.resolve(i);
  }
  /** Size in bits that the stored form of a bitmap has when it is put together. */
  spanOf(oid: Oid): number {
    let span = 0;
    let i = this.position(oid);
    for (let steps = 0; i >= 0 && steps <= this.count; steps++) {
      const e = this.entry(i);
      span = Math.max(span, e.bits.bits);
      i = e.base;
    }
    return span;
  }
  private resolve(i: number): Bits {
    const chain: { i: number; bits: Ewah }[] = [];
    let at = i;
    let bits = this.done.get(at);
    while (!bits) {
      const e = this.entry(at);
      chain.push({ i: at, bits: e.bits });
      if (e.base < 0) bits = new Bits();
      else {
        if (chain.length > this.count) throw fatal("corrupt bitmap lookup table: xor chain exceeds entry count", "OBJECT_CORRUPT");
        bits = this.done.get((at = e.base));
      }
    }
    for (let c = chain.pop(); c; c = chain.pop()) {
      bits = unpackInto(c.bits, bits.clone(), "xor");
      this.done.set(c.i, bits);
    }
    return bits;
  }

  /** Commits with a bitmap, in the order of the file (or of its table). */
  *commits(): Generator<{ oid: Oid; bit: number; offset: number }> {
    if (this.table >= 0) {
      for (let i = 0; i < this.count; i++) {
        const { row, offset } = this.tableRow(i);
        const bit = this.source.bitOfRow(row);
        yield { oid: this.source.oid(bit), bit, offset };
      }
      return;
    }
    for (const row of this.byRow.keys()) {
      const bit = this.source.bitOfRow(row);
      yield { oid: this.source.oid(bit), bit, offset: -1 };
    }
  }

  typeBits(type: ObjectType): Bits {
    return unpackBits(this.types[type]);
  }
  /** Hash of the name an object was found under, or 0. */
  nameHash(bit: number): number {
    return this.hashes < 0 || bit < this.first ? 0 : u32(this.data, this.hashes + (this.source.row(bit) - this.first) * 4);
  }
  get hasHashes(): boolean {
    return this.hashes >= 0;
  }
  /** Keep no unpacked bitmaps. */
  forget(): void {
    this.done.clear();
  }
}

/** A number that stands for the contents of a packed bitmap. */
export function ewahChecksum(bits: Bits, size: number): number {
  const e = packBits(bits, size);
  let sum = e.bits;
  for (let i = 0; i < e.words.length; i += 2) {
    for (const w of [e.words[i + 1]!, e.words[i]!]) {
      for (let s = 0; s < 32; s += 8) sum = (Math.imul(sum, 31) + ((w >>> s) & 0xff)) >>> 0;
    }
  }
  return sum;
}
