import type { ObjectType, Oid } from "../objects/hash.js";
import type { BStr } from "../util/bytes.js";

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

/** All objects heard of so far. */
export class KnownObjects {
  private readonly all = new Map<Oid, Known>();

  peek(oid: Oid): Known | undefined {
    return this.all.get(oid);
  }
  get(oid: Oid): Known {
    let k = this.all.get(oid);
    if (!k) this.all.set(oid, (k = new Known(oid)));
    return k;
  }

  /**
   * The order in which objects are reported: that of an open hash table which
   * starts with 32 slots and doubles when half full. Null where a slot is free.
   */
  slots(): (Known | null)[] {
    if (this.all.size === 0) return [];
    let slots: (Known | null)[] = new Array<Known | null>(FIRST_SIZE).fill(null);
    let count = 0;
    const put = (k: Known): void => {
      const mask = slots.length - 1;
      let i = firstBytes(k.oid) & mask;
      while (slots[i]) i = (i + 1) & mask;
      slots[i] = k;
    };
    for (const k of this.all.values()) {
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
