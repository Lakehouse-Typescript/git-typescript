import type { ObjectType, Oid } from "../objects/hash.js";
import { fromHex, toHex, type BStr } from "../util/bytes.js";

/** What is known about one object, whether it was found or only mentioned. */
export class Known {
  /** What it was first used as, or found to be. */
  type: ObjectType | null = null;
  /** Found in one of the places that were looked through. */
  present = false;
  /** Something that keeps objects alive leads here. */
  reached = false;
  /** Another object links to it. */
  used = false;
  /** How to get to it, such as "HEAD~2:src/". */
  name: BStr | null = null;
  /** Objects it links to, once read and as far as they are kept. */
  links: readonly Known[] | null = null;
  constructor(readonly oid: Oid) {}
}

const FIRST_SIZE = 32;

/** All objects heard of so far. Trees mention most of them many times over, so ids are looked up as the bytes they are there. */
export class KnownObjects {
  /** In the order in which they came up. */
  private readonly all: Known[] = [];
  private ids: Uint8Array;
  private table = new Int32Array(1 << 10);

  constructor(private readonly rawsz: number) {
    this.ids = new Uint8Array(rawsz << 9);
  }

  peek(oid: Oid): Known | undefined {
    return this.all[this.table[this.find(fromHex(oid), 0)]! - 1];
  }
  get(oid: Oid): Known {
    return this.at(fromHex(oid), 0);
  }
  /** The object whose id is stored at `at`. */
  at(b: Uint8Array, at: number): Known {
    const { all, rawsz } = this;
    const n = this.table[this.find(b, at)]!;
    if (n !== 0) return all[n - 1]!;
    if (all.length * rawsz === this.ids.length) this.grow();
    for (let i = 0, to = all.length * rawsz; i < rawsz; i++) this.ids[to + i] = b[at + i]!;
    const k = new Known(toHex(b, at, at + rawsz));
    this.table[this.find(b, at)] = all.push(k);
    return k;
  }

  /** The place of an id in the table, or the free one where it belongs. Ids are random enough to do without hashing. */
  private find(b: Uint8Array, at: number): number {
    const { table, ids, rawsz } = this;
    const mask = table.length - 1;
    for (let slot = (b[at]! | (b[at + 1]! << 8) | (b[at + 2]! << 16) | (b[at + 3]! << 24)) & mask; ; slot = (slot + 1) & mask) {
      const n = table[slot]!;
      if (n === 0) return slot;
      const from = (n - 1) * rawsz;
      let i = 0;
      while (i < rawsz && ids[from + i] === b[at + i]) i++;
      if (i === rawsz) return slot;
    }
  }
  private grow(): void {
    const { ids, rawsz, all } = this;
    this.ids = new Uint8Array(ids.length * 2);
    this.ids.set(ids);
    this.table = new Int32Array(this.table.length * 2);
    for (let n = 0; n < all.length; n++) this.table[this.find(ids, n * rawsz)] = n + 1;
  }

  /**
   * The order in which objects are reported: that of an open hash table which
   * starts with 32 slots and doubles when half full. Null where a slot is free.
   */
  slots(): (Known | null)[] {
    if (this.all.length === 0) return [];
    let slots: (Known | null)[] = new Array<Known | null>(FIRST_SIZE).fill(null);
    let count = 0;
    const put = (k: Known): void => {
      const mask = slots.length - 1;
      let i = firstBytes(k.oid) & mask;
      while (slots[i]) i = (i + 1) & mask;
      slots[i] = k;
    };
    for (const k of this.all) {
      if (2 * count >= slots.length - 1) {
        const old = slots;
        slots = new Array<Known | null>(old.length * 2).fill(null);
        for (const o of old) if (o) put(o);
      }
      put(k);
      count++;
    }
    return slots;
  }
}

/** The first four bytes of an id as a little-endian number. */
function firstBytes(oid: Oid): number {
  const n = parseInt(oid.slice(0, 8), 16);
  return (n >>> 24) | ((n >>> 8) & 0xff00) | ((n << 8) & 0xff0000) | (n << 24);
}
