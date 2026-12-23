import type { BStr } from "./bytes.js";
import { cmp } from "./bytes.js";

const isDigit = (s: BStr, i: number): boolean => {
  const c = s.charCodeAt(i);
  return c >= 48 && c <= 57;
};

/** Order version numbers the way strverscmp does: "1.9" before "1.10", leading zeros as fractions. */
function compareNumbers(a: BStr, b: BStr, at: number): number {
  let start = at;
  while (start > 0 && isDigit(a, start - 1)) start--;
  let enda = at;
  let endb = at;
  while (isDigit(a, enda)) enda++;
  while (isDigit(b, endb)) endb++;
  if (enda === start || endb === start) return cmp(a.slice(at), b.slice(at));
  const zeroA = a[start] === "0";
  const zeroB = b[start] === "0";
  if (!zeroA && !zeroB) return enda - endb || cmp(a.slice(at), b.slice(at));
  if (at === start) return cmp(a.slice(at), b.slice(at));
  // Fractions: more leading zeros come first, and "0" itself after everything longer.
  const zerosA = countZeros(a, start);
  const zerosB = countZeros(b, start);
  if (zerosA !== zerosB) return zerosB - zerosA;
  if ((enda === at) !== (endb === at)) {
    const allZeros = start + zerosA >= at;
    if (allZeros) return enda === at ? 1 : -1;
  }
  return cmp(a.slice(at), b.slice(at));
}

function countZeros(s: BStr, at: number): number {
  let n = 0;
  while (s[at + n] === "0") n++;
  return n;
}

/** Position in the suffix list of the suffix around the first difference, or -1. */
function suffixAt(s: BStr, off: number, suffixes: readonly BStr[]): number {
  let best = -1;
  let bestStart = Infinity;
  for (let i = 0; i < suffixes.length; i++) {
    const x = suffixes[i]!;
    if (x === "") continue;
    const at = s.indexOf(x, Math.max(0, off - x.length));
    if (at < 0 || at > off) continue;
    if (at < bestStart || (at === bestStart && x.length > suffixes[best]!.length)) {
      best = i;
      bestStart = at;
    }
  }
  return best;
}

export function versionCompare(a: BStr, b: BStr, suffixes: readonly BStr[] = []): number {
  if (a === b) return 0;
  let i = 0;
  const n = Math.min(a.length, b.length);
  while (i < n && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  if (suffixes.length) {
    const sa = suffixAt(a, i, suffixes);
    const sb = suffixAt(b, i, suffixes);
    if (sa !== sb) {
      const plain = suffixes.indexOf("");
      const rank = (x: number): number => (x >= 0 ? x : plain >= 0 ? plain : suffixes.length);
      return rank(sa) - rank(sb);
    }
  }
  return compareNumbers(a, b, i);
}
