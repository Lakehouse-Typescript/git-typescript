import type { BStr } from "../util/bytes.js";

/**
 * Sort keys that bring paths with the same ending together, so that likely delta
 * partners meet in the search window. Bitmap files store them, hence the exact values.
 */

const isBlank = (c: number): boolean => c === 32 || c === 9 || c === 10 || c === 13;

/** The last characters weigh most; about sixteen of them count. */
export function nameHash(path: BStr): number {
  let h = 0;
  for (let i = 0; i < path.length; i++) {
    const c = path.charCodeAt(i);
    if (!isBlank(c)) h = ((h >>> 2) + (c << 24)) >>> 0;
  }
  return h;
}

const REVERSED = Uint32Array.from({ length: 256 }, (_, c) => {
  let r = 0;
  for (let bit = 0; bit < 8; bit++) if (c & (1 << bit)) r |= 0x80 >> bit;
  return r;
});

/** Like `nameHash` for the last component, with the directories above it mixed into the lower bits. */
export function pathHash(path: BStr): number {
  let h = 0;
  let dirs = 0;
  for (let i = 0; i < path.length; i++) {
    const c = path.charCodeAt(i);
    if (isBlank(c)) continue;
    if (c === 47) {
      dirs = ((dirs >>> 6) ^ h) >>> 0;
      h = 0;
    } else {
      h = ((h >>> 2) + (REVERSED[c]! << 24)) >>> 0;
    }
  }
  return ((dirs >>> 6) ^ h) >>> 0;
}
