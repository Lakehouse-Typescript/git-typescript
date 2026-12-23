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
/** PRIME to the power of BLOCK: what a byte weighs once it leaves the window. */
const LEAVING = (() => {
  let p = 1;
  for (let i = 0; i < BLOCK; i++) p = Math.imul(p, PRIME);
  return p;
})();
const SPREAD = 0x9e3779b1 | 0;
/** Offset of the first block. It decides which small objects are worth a delta; from here the choice is what git users know. */
const FIRST = 1;
/** Longest list of equal blocks that is looked through. */
const CHAIN = 64;

function hashAt(b: Uint8Array, at: number): number {
  let h = 0;
  for (let i = at; i < at + BLOCK; i++) h = (Math.imul(h, PRIME) + b[i]!) | 0;
  return h;
}

/** Index of a source buffer that many targets can be compared with. */
export class DeltaIndex {
  private readonly head: Int32Array;
  private readonly next: Int32Array;
  private readonly tags: Int32Array;
  private readonly shift: number;
  constructor(readonly source: Uint8Array) {
    const blocks = Math.max(0, Math.floor((source.length - FIRST) / BLOCK));
    let bits = 4;
    while (1 << bits < blocks && bits < 24) bits++;
    this.shift = 32 - bits;
    this.head = new Int32Array(1 << bits).fill(-1);
    this.next = new Int32Array(blocks);
    this.tags = new Int32Array(blocks);
    const { head, next, tags, shift } = this;
    const crowded = new Uint8Array(1 << bits);
    let after = 0;
    for (let b = blocks - 1; b >= 0; b--) {
      const h = hashAt(source, FIRST + b * BLOCK);
      const slot = Math.imul(h, SPREAD) >>> shift;
      // Of a run of equal blocks only the first few are worth finding.
      if (h === after && b + 1 < blocks && head[slot] === b + 1) {
        next[b] = next[b + 1]!;
        tags[b] = h;
        head[slot] = b;
        continue;
      }
      after = h;
      if (crowded[slot]! >= CHAIN) continue;
      crowded[slot]!++;
      tags[b] = h;
      next[b] = head[slot]!;
      head[slot] = b;
    }
  }

  /** Memory taken besides the source. */
  get bytes(): number {
    return (this.head.length + 2 * this.next.length) * 4;
  }

  /** Delta that turns the source into `target`, or null when it would exceed `max` bytes. */
  encode(target: Uint8Array, max = Infinity): Uint8Array | null {
    const { source: src, head: heads, next, tags, shift } = this;
    const n = target.length;
    const end = src.length;
    // Literals cost one byte in 127 extra, copies replace at least as much as they take.
    const room = Math.min(max, n + 20);
    const out = alloc(room + Math.ceil(room / 127) + 160);
    let op = 0;
    const size = (v: number): void => {
      while (v >= 128) {
        out[op++] = (v % 128) | 128;
        v = Math.floor(v / 128);
      }
      out[op++] = v;
    };
    size(end);
    size(n);
    const same = matcher(src, target);
    let lit = 0;
    let at = 0;
    let h = n >= BLOCK ? hashAt(target, 0) : 0;
    while (at + BLOCK <= n) {
      let bestLen = 0;
      let bestOff = 0;
      for (let b = heads[Math.imul(h, SPREAD) >>> shift]!; b >= 0; b = next[b]!) {
        if (tags[b] !== h) continue;
        const off = FIRST + b * BLOCK;
        if (bestLen > 0 && src[off + bestLen] !== target[at + bestLen]) continue;
        const lim = Math.min(end - off, n - at);
        const l = same(off, at, lim);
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
        if (op + at + BLOCK - lit > max) return null;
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
        let c = 0x80;
        const mark = op++;
        for (let i = 0, v = bestOff; i < 4; i++, v = Math.floor(v / 256)) {
          if (v % 256) {
            out[op++] = v % 256;
            c |= 1 << i;
          }
        }
        if (l !== 0x10000) {
          if (l & 255) {
            out[op++] = l & 255;
            c |= 0x10;
          }
          if (l >> 8) {
            out[op++] = l >> 8;
            c |= 0x20;
          }
        }
        out[mark] = c;
        bestOff += l;
        bestLen -= l;
        if (op > max) return null;
      }
      lit = at;
      if (at + BLOCK <= n) h = hashAt(target, at);
    }
    if (op + n - lit > max) return null;
    op = insert(out, op, target, lit, n);
    return op > max ? null : out.slice(0, op);
  }
}

/** Counts equal bytes, four at a time where the two buffers line up. */
function matcher(a: Uint8Array, b: Uint8Array): (i: number, j: number, most: number) => number {
  const words = (x: Uint8Array): Uint32Array => new Uint32Array(x.buffer, 0, x.buffer.byteLength >>> 2);
  const wa = words(a);
  const wb = words(b);
  const ao = a.byteOffset;
  const bo = b.byteOffset;
  return (i, j, most) => {
    let n = 0;
    if (((ao + i - bo - j) & 3) === 0) {
      while (n < most && (ao + i + n) & 3) {
        if (a[i + n] !== b[j + n]) return n;
        n++;
      }
      let p = (ao + i + n) >>> 2;
      let q = (bo + j + n) >>> 2;
      const stop = p + ((most - n) >>> 2);
      const from = p;
      while (p < stop && wa[p] === wb[q]) {
        p++;
        q++;
      }
      n += (p - from) * 4;
    }
    while (n < most && a[i + n] === b[j + n]) n++;
    return n;
  };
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
