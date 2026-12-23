import { isBinary } from "../worktree/convert.js";
import { MAX_SCORE } from "./types.js";

/**
 * Content cut into lines, long ones into runs of 64 bytes, and how many bytes
 * each distinct piece accounts for. Order does not matter, so two files can be
 * compared without lining them up.
 */
export interface Pieces {
  /** Bytes of the whole file. */
  size: number;
  /** Sorted identifiers of the distinct pieces. */
  ids: Float64Array;
  bytes: Uint32Array;
}

const PIECE = 64;

export function cutPieces(data: Uint8Array, text = !isBinary(data)): Pieces {
  const n = data.length;
  const all = new Float64Array(Math.max(16, (n >> 3) + 1));
  let list = all;
  let count = 0;
  let h = 0x811c9dc5;
  let len = 0;
  const flush = (): void => {
    if (count === list.length) {
      const next = new Float64Array(count * 2);
      next.set(list);
      list = next;
    }
    list[count++] = (h >>> 0) * 128 + len;
    h = 0x811c9dc5;
    len = 0;
  };
  for (let i = 0; i < n; i++) {
    const c = data[i]!;
    // Line endings alone do not make text files different.
    if (text && c === 13 && data[i + 1] === 10) continue;
    h = Math.imul(h ^ c, 0x01000193);
    h ^= h >>> 15;
    if (++len === PIECE || c === 10) flush();
  }
  if (len) flush();
  const sorted = list.subarray(0, count).sort();
  const ids = new Float64Array(count);
  const bytes = new Uint32Array(count);
  let k = -1;
  for (let i = 0; i < count; i++) {
    const id = sorted[i]!;
    if (k < 0 || ids[k] !== id) ids[++k] = id;
    bytes[k]! += id % 128;
  }
  return { size: n, ids: ids.subarray(0, k + 1), bytes: bytes.subarray(0, k + 1) };
}

/** Bytes of `a` found again in `b`, and bytes of `b` that are new. */
export function comparePieces(a: Pieces, b: Pieces): { kept: number; added: number } {
  let kept = 0;
  let added = 0;
  let i = 0;
  let j = 0;
  const { ids: x, bytes: p } = a;
  const { ids: y, bytes: q } = b;
  while (i < x.length && j < y.length) {
    const d = x[i]! - y[j]!;
    if (d < 0) i++;
    else if (d > 0) added += q[j++]!;
    else {
      const m = p[i++]!;
      const n = q[j++]!;
      if (m < n) {
        kept += m;
        added += n - m;
      } else kept += n;
    }
  }
  while (j < y.length) added += q[j++]!;
  return { kept, added };
}

/** Similarity of two files out of MAX_SCORE, or 0 when it cannot reach `least`. */
export function similarity(a: Pieces, b: Pieces, least: number): number {
  const big = Math.max(a.size, b.size);
  if (sizesRuleOut(a.size, b.size, least) || b.size === 0) return 0;
  return Math.floor((comparePieces(a, b).kept * MAX_SCORE) / big);
}

/** Files of very different size cannot be similar. */
export function sizesRuleOut(a: number, b: number, least: number): boolean {
  return Math.max(a, b) * (MAX_SCORE - least) < Math.abs(a - b) * MAX_SCORE;
}
