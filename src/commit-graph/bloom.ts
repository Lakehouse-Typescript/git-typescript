import { putU32, unbin, type BStr } from "../util/bytes.js";

/** How the Bloom filters of a commit-graph are made; filters made differently cannot be compared. */
export interface BloomSettings {
  /** 1 hashes bytes from 0x80 on as if they were negative, 2 as they are. */
  version: number;
  /** Bits set for each path. */
  hashes: number;
  /** Size of a filter per path in it. */
  bits: number;
}

export const DEFAULT_BLOOM: BloomSettings = { version: 1, hashes: 7, bits: 10 };
/** Stands for "everything changed". */
export const FULL_FILTER = Uint8Array.of(0xff);
/** Of a commit that changed nothing. */
export const NO_CHANGE = Uint8Array.of(0);

export const sameSettings = (a: BloomSettings, b: BloomSettings): boolean => a.version === b.version && a.hashes === b.hashes && a.bits === b.bits;

export function encodeSettings(s: BloomSettings): Uint8Array {
  const b = new Uint8Array(12);
  putU32(b, 0, s.version);
  putU32(b, 4, s.hashes);
  putU32(b, 8, s.bits);
  return b;
}

/** Both hashes of a path; all bit numbers follow from them. */
export interface BloomKey {
  a: number;
  b: number;
}

const SEED_A = 0x293ae76f;
const SEED_B = 0x7e646e2c;

const mix = (k: number): number => {
  k = Math.imul(k, 0xcc9e2d51);
  return Math.imul((k << 15) | (k >>> 17), 0x1b873593);
};

/** Murmur3 with 32 bits. */
export function murmur3(b: Uint8Array | Int8Array, seed: number): number {
  const n = b.length;
  const whole = n & ~3;
  let h = seed;
  for (let i = 0; i < whole; i += 4) {
    h ^= mix(b[i]! | (b[i + 1]! << 8) | (b[i + 2]! << 16) | (b[i + 3]! << 24));
    h = (h << 13) | (h >>> 19);
    h = (Math.imul(h, 5) + 0xe6546b64) | 0;
  }
  let k = 0;
  for (let i = n - 1; i >= whole; i--) k ^= b[i]! << (8 * (i - whole));
  if (n > whole) h ^= mix(k);
  h ^= n;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
}

export function bloomKey(path: BStr, version: number): BloomKey {
  const raw = unbin(path);
  const b = version === 1 ? new Int8Array(raw.buffer, raw.byteOffset, raw.length) : raw;
  return { a: murmur3(b, SEED_A), b: murmur3(b, SEED_B) };
}

/** False when the path is certainly not in the filter. */
export function mayHold(filter: Uint8Array, key: BloomKey, hashes: number): boolean {
  const size = filter.length * 8;
  for (let i = 0; i < hashes; i++) {
    const bit = ((key.a + Math.imul(i, key.b)) >>> 0) % size;
    if ((filter[bit >> 3]! & (1 << (bit & 7))) === 0) return false;
  }
  return true;
}

export function makeFilter(paths: ReadonlySet<BStr>, s: BloomSettings): Uint8Array {
  if (!paths.size) return NO_CHANGE;
  const out = new Uint8Array(Math.floor((paths.size * s.bits + 7) / 8));
  const size = out.length * 8;
  for (const p of paths) {
    const { a, b } = bloomKey(p, s.version);
    for (let i = 0; i < s.hashes; i++) {
      const bit = ((a + Math.imul(i, b)) >>> 0) % size;
      out[bit >> 3]! |= 1 << (bit & 7);
    }
  }
  return out;
}
