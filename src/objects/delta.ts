import { alloc } from "../util/bytes.js";

/** Copy/insert deltas as stored in packs (see gitformat-pack, "Deltified representation"). */

/** `message` is empty when there is nothing to add to "failed to apply delta". */
export class DeltaError extends Error {}
const WILD = "delta replay has gone wild";

export function deltaSizes(delta: Uint8Array): { source: number; target: number; at: number } {
  let at = 0;
  const varint = (): number => {
    let v = 0;
    let mul = 1;
    let b: number;
    do {
      if (at >= delta.length) throw new DeltaError("");
      b = delta[at++]!;
      v += (b & 0x7f) * mul;
      mul *= 128;
    } while (b & 0x80);
    return v;
  };
  const source = varint();
  const target = varint();
  return { source, target, at };
}

export function applyDelta(base: Uint8Array, delta: Uint8Array): Uint8Array {
  const h = deltaSizes(delta);
  if (h.source !== base.length) throw new DeltaError("");
  const out = alloc(h.target);
  let at = h.at;
  let op = 0;
  const end = delta.length;
  while (at < end) {
    const c = delta[at++]!;
    if (c & 0x80) {
      let off = 0;
      let len = 0;
      if (c & 0x01) off = delta[at++]!;
      if (c & 0x02) off |= delta[at++]! << 8;
      if (c & 0x04) off |= delta[at++]! << 16;
      if (c & 0x08) off += delta[at++]! * 0x1000000;
      if (c & 0x10) len = delta[at++]!;
      if (c & 0x20) len |= delta[at++]! << 8;
      if (c & 0x40) len |= delta[at++]! << 16;
      if (len === 0) len = 0x10000;
      if (off + len > base.length || op + len > h.target) throw new DeltaError(WILD);
      if (len < 24) for (let i = 0; i < len; i++) out[op + i] = base[off + i]!;
      else out.set(base.subarray(off, off + len), op);
      op += len;
    } else if (c > 0) {
      if (at + c > end || op + c > h.target) throw new DeltaError(WILD);
      if (c < 24) for (let i = 0; i < c; i++) out[op + i] = delta[at + i]!;
      else out.set(delta.subarray(at, at + c), op);
      at += c;
      op += c;
    } else {
      throw new DeltaError("unexpected delta opcode 0");
    }
  }
  if (op !== h.target) throw new DeltaError(WILD);
  return out;
}

const BLOCK = 16;
const PRIME = 0x01000193;
/** Powers of PRIME: what the bytes of a block weigh, the last one first, and at BLOCK a byte that leaves. */
const [, P1, P2, P3, P4, P5, P6, P7, P8, P9, P10, P11, P12, P13, P14, P15, LEAVING] = (() => {
  const p = [1];
  for (let i = 0; i < BLOCK; i++) p.push(Math.imul(p[i]!, PRIME));
  return p as [number, number, number, number, number, number, number, number, number, number, number, number, number, number, number, number, number];
})();
const SPREAD = 0x9e3779b1 | 0;
/** Offset of the first block. It decides which small objects are worth a delta; from here the choice is what git users know. */
const FIRST = 1;
/** A slot of the hash table holds the number of the first block in its list plus one, and above that the length of the list. */
const COUNT = 25;
const MOST_BLOCKS = 2 ** COUNT - 1;
const FIRST_OF = MOST_BLOCKS;
/** From so many blocks on there is a sieve, */
const LARGE = 1 << 14;
/** which has 2 to the power of this as many bits as the table has slots. */
const SIEVE = 3;
/** Longest list of blocks with the same hash that is looked through. */
const CHAIN = 63;

/** Sums up independent products, which processors work out side by side. */
function hashAt(b: Uint8Array, at: number): number {
  const q = Math.imul(b[at]!, P15) + Math.imul(b[at + 1]!, P14) + Math.imul(b[at + 2]!, P13) + Math.imul(b[at + 3]!, P12);
  const r = Math.imul(b[at + 4]!, P11) + Math.imul(b[at + 5]!, P10) + Math.imul(b[at + 6]!, P9) + Math.imul(b[at + 7]!, P8);
  const s = Math.imul(b[at + 8]!, P7) + Math.imul(b[at + 9]!, P6) + Math.imul(b[at + 10]!, P5) + Math.imul(b[at + 11]!, P4);
  const t = Math.imul(b[at + 12]!, P3) + Math.imul(b[at + 13]!, P2) + Math.imul(b[at + 14]!, P1) + b[at + 15]!;
  return (q + r + s + t) | 0;
}

const LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
const wordsOf = (b: Uint8Array): Uint32Array => new Uint32Array(b.buffer, 0, b.buffer.byteLength >>> 2);

/** Something to find deltas for. Worth keeping when it is compared with several sources. */
export class DeltaTarget {
  readonly words: Uint32Array;
  private space: Uint8Array | null = null;
  constructor(readonly data: Uint8Array) {
    this.words = wordsOf(data);
  }

  /** Where a delta can be put together; the next one overwrites it. */
  room(size: number): Uint8Array {
    if (!this.space || this.space.length < size) this.space = alloc(size);
    return this.space;
  }
}

/** Index of a source buffer that many targets can be compared with. */
export class DeltaIndex {
  /** Slots, then for each block its hash and the next one of the list. */
  private readonly table: Int32Array;
  private readonly shift: number;
  /** A bit for every hash that occurs, SIEVE times as many as slots. Tells most other places apart without a look at a table that no cache holds. */
  private readonly sieve: Int32Array | null;
  private readonly words: Uint32Array;

  constructor(readonly source: Uint8Array) {
    const blocks = Math.min(MOST_BLOCKS, Math.max(0, Math.floor((source.length - FIRST) / BLOCK)));
    let bits = 4;
    while (1 << bits < blocks && bits < 24) bits++;
    const shift = 32 - bits;
    const slots = 1 << bits;
    const table = new Int32Array(slots + 2 * blocks);
    const sieve = blocks < LARGE ? null : new Int32Array(1 << (bits + SIEVE - 5));
    this.shift = shift;
    this.table = table;
    this.sieve = sieve;
    this.words = wordsOf(source);
    let after = 0;
    for (let b = blocks - 1; b >= 0; b--) {
      const h = hashAt(source, FIRST + b * BLOCK);
      const spread = Math.imul(h, SPREAD);
      const slot = spread >>> shift;
      if (sieve !== null) sieve[spread >>> (shift - SIEVE + 5)]! |= 1 << (spread >>> (shift - SIEVE));
      const head = table[slot]!;
      const e = slots + 2 * b;
      const count = head >>> COUNT;
      // Of a run of equal blocks only the first few are worth finding.
      if (h === after && b + 1 < blocks && (head & FIRST_OF) === b + 2) {
        table[e] = h;
        table[e + 1] = table[e + 3]!;
        table[slot] = (count << COUNT) | (b + 1);
        continue;
      }
      after = h;
      if (count >= CHAIN) continue;
      table[e] = h;
      table[e + 1] = head & FIRST_OF;
      table[slot] = ((count + 1) << COUNT) | (b + 1);
    }
  }

  /** Memory taken besides the source. */
  get bytes(): number {
    return this.table.length * 4;
  }

  /** Delta that turns the source into the target, or null when it would exceed `max` bytes. */
  encode(to: Uint8Array | DeltaTarget, max = Infinity): Uint8Array | null {
    const goal = to instanceof DeltaTarget ? to : new DeltaTarget(to);
    const target = goal.data;
    const { source: src, table, shift, sieve } = this;
    const bit = shift - SIEVE;
    const word = bit + 5;
    const entries = (1 << (32 - shift)) - 2;
    const n = target.length;
    const end = src.length;
    // Literals cost one byte in 127 extra, copies replace at least as much as they take.
    const room = Math.min(max, n + 20);
    const out = goal.room(room + Math.ceil(room / 127) + 160);
    let op = varint(out, varint(out, 0, end), n);
    let lit = 0;
    let at = 0;
    let h = n >= BLOCK ? hashAt(target, 0) : 0;
    while (at + BLOCK <= n) {
      let bestLen = 0;
      let bestOff = 0;
      const spread = Math.imul(h, SPREAD);
      const known = sieve === null || (sieve[spread >>> word]! >>> (spread >>> bit)) & 1;
      if (known) for (let b = table[spread >>> shift]! & FIRST_OF; b !== 0; b = table[entries + 2 * b + 1]!) {
        if (table[entries + 2 * b] !== h) continue;
        const off = FIRST + (b - 1) * BLOCK;
        if (bestLen > 0 && src[off + bestLen] !== target[at + bestLen]) continue;
        const l = this.same(off, goal, at, Math.min(end - off, n - at));
        if (l > bestLen) {
          bestLen = l;
          bestOff = off;
          if (l >= 4096) break;
        }
      }
      if (bestLen < BLOCK) {
        if (at + BLOCK < n) h = (Math.imul(h, PRIME) + target[at + BLOCK]! - Math.imul(target[at]!, LEAVING)) | 0;
        at++;
        // The block just looked at counts, too: a delta this close to the limit gains little.
        // Only the first byte is free, as that is where blocks of the source begin.
        if (at > FIRST && op + at + BLOCK - lit > max) return null;
        continue;
      }
      while (at > lit && bestOff > 0 && src[bestOff - 1] === target[at - 1]) {
        at--;
        bestOff--;
        bestLen++;
      }
      op = insert(out, op, target, lit, at);
      if (op > max) return null;
      at += bestLen;
      while (bestLen > 0) {
        const l = Math.min(bestLen, 0x10000);
        if (bestOff > 0xffffffff) return null;
        op = copy(out, op, bestOff, l);
        bestOff += l;
        bestLen -= l;
        if (op > max) return null;
      }
      lit = at;
      if (at + BLOCK <= n) h = hashAt(target, at);
    }
    if (op + n - lit > max) return null;
    op = insert(out, op, target, lit, n);
    if (op > max) return null;
    // A copy: slice() of a Buffer would share the memory that the next delta goes to.
    const delta = alloc(op);
    delta.set(out.subarray(0, op));
    return delta;
  }

  /** How many bytes from `i` of the source on are those from `j` of the target on. */
  private same(i: number, goal: DeltaTarget, j: number, most: number): number {
    const { source: a, words: wa } = this;
    const { data: b, words: wb } = goal;
    let n = 0;
    while (n < most && (b.byteOffset + j + n) & 3) {
      if (a[i + n] !== b[j + n]) return n;
      n++;
    }
    const first = a.byteOffset + i + n;
    let p = first >>> 2;
    let q = (b.byteOffset + j + n) >>> 2;
    const from = q;
    const off = (first & 3) * 8;
    if (off === 0) {
      const stop = q + ((most - n) >>> 2);
      while (q < stop && wa[p] === wb[q]) {
        p++;
        q++;
      }
    } else if (LITTLE_ENDIAN) {
      const stop = q + Math.min((most - n) >>> 2, wa.length - 1 - p);
      let low = wa[p]!;
      while (q < stop) {
        const high = wa[++p]!;
        if (((low >>> off) | (high << (32 - off))) !== (wb[q]! | 0)) break;
        low = high;
        q++;
      }
    }
    n += (q - from) * 4;
    while (n < most && a[i + n] === b[j + n]) n++;
    return n;
  }
}

function varint(out: Uint8Array, op: number, v: number): number {
  while (v >= 128) {
    out[op++] = (v % 128) | 128;
    v = Math.floor(v / 128);
  }
  out[op++] = v;
  return op;
}

/** Instruction to take `len` bytes (at most 0x10000) from `off` of the source. Returns the new end of the delta. */
function copy(out: Uint8Array, op: number, off: number, len: number): number {
  let c = 0x80;
  const mark = op++;
  for (let i = 0; i < 4; i++) {
    const v = (off >>> (8 * i)) & 255;
    if (v === 0) continue;
    out[op++] = v;
    c |= 1 << i;
  }
  if (len !== 0x10000) {
    if (len & 255) {
      out[op++] = len & 255;
      c |= 0x10;
    }
    if (len >> 8) {
      out[op++] = len >> 8;
      c |= 0x20;
    }
  }
  out[mark] = c;
  return op;
}

/** Literal bytes `from`..`to` of the target. Returns the new end of the delta. */
function insert(out: Uint8Array, op: number, target: Uint8Array, from: number, to: number): number {
  while (from < to) {
    const n = Math.min(127, to - from);
    out[op++] = n;
    if (n < 24) for (let i = 0; i < n; i++) out[op + i] = target[from + i]!;
    else out.set(target.subarray(from, from + n), op);
    op += n;
    from += n;
  }
  return op;
}
