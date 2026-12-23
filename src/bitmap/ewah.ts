import { putU32, u32 } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { Bits } from "./bits.js";

/**
 * Sets of bits as the files keep them: words of 64 bits, where a marker word says how
 * many words of equal bits follow and how many plain ones after those.
 */
export interface Ewah {
  /** Size of the plain form. */
  bits: number;
  /** The words as stored, two entries each, the upper half first. */
  words: Uint32Array;
  /** Where the last marker is. */
  marker: number;
}

const MAX_RUN = 0xffffffff;
const MAX_PLAIN = 0x7fffffff;

/** Pack a set; up to the last word with something in it, or `size` bits, empty ones included. */
export function packBits(set: Bits, size?: number): Ewah {
  const { words } = set;
  let end = size === undefined ? words.length >>> 1 : Math.ceil(size / 64);
  if (size === undefined) while (end > 0 && words[end * 2 - 1] === 0 && words[end * 2 - 2] === 0) end--;
  const out = new Uint32Array(end * 4 + 2);
  let n = 2;
  let marker = 0;
  let bit = 0;
  let run = 0;
  let plain = 0;
  const seal = (): void => {
    // bit | run << 1 | plain << 33
    out[marker + 1] = ((run << 1) | bit) >>> 0;
    out[marker] = ((plain << 1) | (run >>> 31)) >>> 0;
  };
  const next = (): void => {
    seal();
    marker = n;
    n += 2;
    bit = run = plain = 0;
  };
  for (let i = 0; i < end; i++) {
    const lo = words[i * 2] ?? 0;
    const hi = words[i * 2 + 1] ?? 0;
    if ((lo === 0 && hi === 0) || (lo === MAX_RUN && hi === MAX_RUN)) {
      const b = lo & 1;
      if (plain > 0 || run === MAX_RUN || (run > 0 && b !== bit)) next();
      bit = b;
      run++;
    } else {
      if (plain === MAX_PLAIN) next();
      out[n++] = hi;
      out[n++] = lo;
      plain++;
    }
  }
  seal();
  return { bits: size ?? end * 64, words: out.slice(0, n), marker: marker >>> 1 };
}

/** Unpack into `into`, combining with what is there. */
export function unpackInto(e: Ewah, into: Bits, how: "or" | "xor"): Bits {
  const src = e.words;
  const total = unpackedWords(e);
  if (into.words.length < total) {
    const bigger = new Uint32Array(total);
    bigger.set(into.words);
    into.words = bigger;
  }
  const { words } = into;
  let at = 0;
  for (let i = 0; i < src.length; ) {
    const hi = src[i]!;
    const lo = src[i + 1]!;
    i += 2;
    const run = (((hi & 1) << 31) | (lo >>> 1)) >>> 0;
    const plain = hi >>> 1;
    if (lo & 1) {
      const end = at + run * 2;
      if (how === "or") words.fill(MAX_RUN, at, end);
      else for (let k = at; k < end; k++) words[k]! ^= MAX_RUN;
    }
    at += run * 2;
    for (let k = 0; k < plain; k++, i += 2, at += 2) {
      if (how === "or") {
        words[at]! |= src[i + 1]!;
        words[at + 1]! |= src[i]!;
      } else {
        words[at]! ^= src[i + 1]!;
        words[at + 1]! ^= src[i]!;
      }
    }
  }
  return into;
}
export const unpackBits = (e: Ewah): Bits => unpackInto(e, new Bits(), "or");

/** Size of the plain form in words of 32 bits; Infinity when the markers do not add up. */
function unpackedWords(e: Ewah): number {
  let n = 0;
  let i = 0;
  while (i < e.words.length) {
    const hi = e.words[i]!;
    const run = (((hi & 1) << 31) | (e.words[i + 1]! >>> 1)) >>> 0;
    n += run + (hi >>> 1);
    i += 2 + (hi >>> 1) * 2;
  }
  return i === e.words.length ? n * 2 : Infinity;
}

export const ewahSize = (e: Ewah): number => 12 + e.words.length * 4;

export function writeEwah(e: Ewah, out: Uint8Array, at: number): number {
  putU32(out, at, e.bits);
  putU32(out, at + 4, e.words.length >>> 1);
  let o = at + 8;
  for (const w of e.words) {
    putU32(out, o, w);
    o += 4;
  }
  putU32(out, o, e.marker);
  return o + 4;
}

/** Read one at `at`. The data stops at `end`, the plain form has at most `limit` bits. */
export function readEwah(b: Uint8Array, at: number, end: number, limit: number): { ewah: Ewah; next: number } {
  const bad = (why: string): Error => fatal(`corrupt ewah bitmap${why}\nfailed to load bitmap index (corrupted?)`, "OBJECT_CORRUPT");
  if (at + 4 > end) throw bad(": eof before bit size");
  if (at + 8 > end) throw bad(": eof before length");
  const count = u32(b, at + 4);
  const last = at + 8 + count * 8;
  if (last > end) throw bad(`: eof in data (${last - end} bytes short)`);
  if (last + 4 > end) throw bad(": eof before rlw");
  const words = new Uint32Array(count * 2);
  for (let i = 0; i < words.length; i++) words[i] = u32(b, at + 8 + i * 4);
  const ewah = { bits: u32(b, at), words, marker: u32(b, last) };
  if (unpackedWords(ewah) > Math.ceil(limit / 64) * 2) throw bad("");
  return { ewah, next: last + 4 };
}
