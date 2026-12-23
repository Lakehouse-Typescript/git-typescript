import { u32, u64 } from "../util/bytes.js";
import type { Bits } from "./bits.js";
import { readEwah, unpackBits } from "./ewah.js";

/** Set in the upper half of an offset that leads to a list of offsets. */
const MANY = 0x80000000;
const TRAILER = 24;

/** A bitmap for a group of commits: what any of them leads to. */
export class PseudoMerge {
  private readonly at: number;
  private parts: { commits: Bits; objects: Bits } | null = null;
  /** Set once its objects were added to a result. */
  used = false;

  constructor(
    private readonly data: Uint8Array,
    offset: number,
    private readonly limit: number,
  ) {
    this.at = offset;
  }
  private load(): { commits: Bits; objects: Bits } {
    if (!this.parts) {
      const a = readEwah(this.data, this.at, this.data.length, this.limit);
      const b = readEwah(this.data, a.next, this.data.length, this.limit);
      this.parts = { commits: unpackBits(a.ewah), objects: unpackBits(b.ewah) };
    }
    return this.parts;
  }
  get commits(): Bits {
    return this.load().commits;
  }
  get objects(): Bits {
    return this.load().objects;
  }
}

/** The part of a .bitmap file with the pseudo-merges. */
export class PseudoMerges {
  readonly all: PseudoMerge[] = [];
  private readonly byOffset = new Map<number, PseudoMerge>();

  private constructor(
    private readonly data: Uint8Array,
    /** Where this part of the file starts. */
    readonly start: number,
    private readonly table: number,
    private readonly rows: number,
    offsets: readonly number[],
    limit: number,
  ) {
    for (const o of offsets) {
      const m = new PseudoMerge(data, o, limit);
      this.all.push(m);
      this.byOffset.set(o, m);
    }
  }

  /** `end` is where this part stops. Null when it cannot be right. */
  static read(data: Uint8Array, end: number, limit: number): PseudoMerges | null {
    if (end < TRAILER) return null;
    const count = u32(data, end - 24);
    const rows = u32(data, end - 20);
    const lookup = u64(data, end - 16);
    const start = end - u64(data, end - 8);
    const table = start + lookup;
    const list = end - TRAILER - count * 8;
    if (start < 0 || list < start || table + rows * 12 > list) return null;
    const offsets = Array.from({ length: count }, (_, i) => u64(data, list + i * 8));
    if (offsets.some((o) => o < start || o >= table)) return null;
    return new PseudoMerges(data, start, table, rows, offsets, limit);
  }

  /** The pseudo-merges that a commit is in. */
  of(bit: number): PseudoMerge[] {
    let lo = 0;
    let hi = this.rows;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (u32(this.data, this.table + mid * 12) < bit) lo = mid + 1;
      else hi = mid;
    }
    const at = this.table + lo * 12;
    if (lo === this.rows || u32(this.data, at) !== bit) return [];
    const upper = u32(this.data, at + 4);
    const offset = (upper & 0x7fffffff) * 2 ** 32 + u32(this.data, at + 8);
    const found = (o: number): PseudoMerge[] => {
      const m = this.byOffset.get(o);
      return m ? [m] : [];
    };
    if (upper < MANY) return found(offset);
    if (offset + 4 > this.data.length) return [];
    const n = u32(this.data, offset);
    if (offset + 4 + n * 8 > this.data.length) return [];
    return Array.from({ length: n }, (_, i) => found(u64(this.data, offset + 4 + i * 8))).flat();
  }
}
