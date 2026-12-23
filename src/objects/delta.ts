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

/** Index of a source buffer that many targets can be compared with. */
export class DeltaIndex {
  private readonly head: Int32Array;
  private readonly next: Int32Array;
  private readonly mask: number;
  constructor(readonly source: Uint8Array) {
    const blocks = Math.floor(source.length / BLOCK);
    let size = 16;
    while (size < blocks) size <<= 1;
    this.mask = size - 1;
    this.head = new Int32Array(size).fill(-1);
    this.next = new Int32Array(blocks);
    const depth = new Uint8Array(size);
    for (let b = blocks - 1; b >= 0; b--) {
      const h = hashAt(source, b * BLOCK) & this.mask;
      // Long runs of one block would make every lookup crawl.
      if (depth[h]! >= 64) continue;
      depth[h]!++;
      this.next[b] = this.head[h]!;
      this.head[h] = b;
    }
  }

  /** Delta that turns the source into `target`, or null when it would exceed `max` bytes. */
  encode(target: Uint8Array, max = Infinity): Uint8Array | null {
    const src = this.source;
    const out: number[] = [];
    const size = (v: number): void => {
      while (v >= 128) {
        out.push((v % 128) | 128);
        v = Math.floor(v / 128);
      }
      out.push(v);
    };
    size(src.length);
    size(target.length);
    let lit = 0;
    let at = 0;
    const flush = (end: number): void => {
      while (lit < end) {
        const n = Math.min(127, end - lit);
        out.push(n);
        for (let i = 0; i < n; i++) out.push(target[lit + i]!);
        lit += n;
      }
    };
    const n = target.length;
    while (at < n) {
      let bestLen = 0;
      let bestOff = 0;
      if (at + BLOCK <= n) {
        for (let b = this.head[hashAt(target, at) & this.mask]!; b >= 0; b = this.next[b]!) {
          const off = b * BLOCK;
          if (bestLen > 0 && src[off + bestLen] !== target[at + bestLen]) continue;
          let l = 0;
          const lim = Math.min(src.length - off, n - at);
          while (l < lim && src[off + l] === target[at + l]) l++;
          if (l > bestLen) {
            bestLen = l;
            bestOff = off;
            if (l >= 4096) break;
          }
        }
      }
      if (bestLen < BLOCK) {
        at++;
        if (out.length + (at - lit) > max) return null;
        continue;
      }
      while (at > lit && bestOff > 0 && src[bestOff - 1] === target[at - 1]) {
        at--;
        bestOff--;
        bestLen++;
      }
      flush(at);
      at += bestLen;
      while (bestLen > 0) {
        const l = Math.min(bestLen, 0x10000);
        const head = out.length;
        let c = 0x80;
        out.push(0);
        const o = [bestOff & 255, (bestOff >>> 8) & 255, (bestOff >>> 16) & 255, Math.floor(bestOff / 0x1000000) & 255];
        for (let i = 0; i < 4; i++) {
          if (o[i]) {
            out.push(o[i]!);
            c |= 1 << i;
          }
        }
        if (l !== 0x10000) {
          if (l & 255) {
            out.push(l & 255);
            c |= 0x10;
          }
          if (l >> 8) {
            out.push(l >> 8);
            c |= 0x20;
          }
        }
        out[head] = c;
        bestOff += l;
        bestLen -= l;
      }
      lit = at;
      if (out.length > max) return null;
    }
    flush(n);
    return out.length > max ? null : Uint8Array.from(out);
  }
}

function hashAt(b: Uint8Array, i: number): number {
  let h = Math.imul(b[i]! | (b[i + 1]! << 8) | (b[i + 2]! << 16) | (b[i + 3]! << 24), 0x9e3779b1);
  h = Math.imul(h ^ (b[i + 4]! | (b[i + 5]! << 8) | (b[i + 6]! << 16) | (b[i + 7]! << 24)), 0x85ebca6b);
  h = Math.imul(h ^ (b[i + 8]! | (b[i + 9]! << 8) | (b[i + 10]! << 16) | (b[i + 11]! << 24)), 0xc2b2ae35);
  h = Math.imul(h ^ (b[i + 12]! | (b[i + 13]! << 8) | (b[i + 14]! << 16) | (b[i + 15]! << 24)), 0x27d4eb2f);
  return h ^ (h >>> 15);
}
