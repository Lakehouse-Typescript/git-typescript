import type { BStr } from "../util/bytes.js";
import type { FuncMatcher } from "./driver.js";
import type { LineRange } from "./line-range.js";
import type { Change } from "./xdiff.js";

/** Grouping changes into hunks with their surroundings. */

export interface HunkOptions {
  context: number;
  interHunk: number;
  functionContext: boolean;
  func: FuncMatcher | null;
}
/** Lines [a0,a1) of the old text and [b0,b1) of the new one, with the changes in between. */
export interface Hunk {
  a0: number;
  a1: number;
  b0: number;
  b1: number;
  changes: Change[];
  func: BStr;
  /** Shown instead of the usual "@@ ... @@". */
  range?: string;
}

const MAX_FUNC = 80;
const chomp = (l: BStr): BStr => (l.endsWith("\n") ? l.slice(0, -1) : l);

/** The text a hunk header shows for a line, or null when the line does not start a function. */
export function funcText(line: BStr, match: FuncMatcher | null): BStr | null {
  let t: BStr | null;
  if (match) t = match(chomp(line));
  else t = /^[A-Za-z_$]/.test(line) ? line.slice(0, MAX_FUNC) : null;
  return t === null ? null : t.replace(/[\t\n\r ]+$/, "").slice(0, MAX_FUNC);
}

const isEmpty = (l: BStr): boolean => /^[\t\n\r ]*$/.test(l);

/** `ignorable[i]` marks changes that are only shown next to others. */
export function makeHunks(a: readonly BStr[], b: readonly BStr[], changes: readonly Change[], o: HunkOptions, ignorable?: readonly boolean[]): Hunk[] {
  const out: Hunk[] = [];
  const isFunc = (l: BStr): boolean => funcText(l, o.func) !== null;
  const n = changes.length;
  const skip = (i: number): boolean => ignorable?.[i] ?? false;
  const near = 2 * o.context + o.interHunk;
  let prevEnd = 0;
  let func = "";
  let looked = -1;
  let i = 0;
  while (i < n) {
    // Leading ignorable changes stay only when a real one follows closely.
    let first = i;
    while (first < n && skip(first)) {
      const next = changes[first + 1];
      const here = changes[first]!;
      if (!next || next.a - (here.a + here.aLen) >= o.context) i = first + 1;
      first++;
    }
    if (i >= n) break;
    let last = i;
    let pendingNew = 0;
    for (let k = i + 1; k < n; k++) {
      const prev = changes[k - 1]!;
      const c = changes[k]!;
      const gap = c.a - (prev.a + prev.aLen);
      if (gap > near) break;
      if (gap < o.context && (!skip(k) || last === k - 1)) {
        last = k;
        pendingNew = 0;
      } else if (gap < o.context && skip(k)) pendingNew += c.bLen;
      else if (last !== k - 1 && c.a + pendingNew - (changes[last]!.a + changes[last]!.aLen) > near) break;
      else if (!skip(k)) {
        last = k;
        pendingNew = 0;
      } else pendingNew += c.bLen;
    }
    let start = changes[i]!;
    let a0 = Math.max(start.a - o.context, 0);
    let b0 = Math.max(start.b - o.context, 0);
    for (let again = o.functionContext; again; ) {
      again = false;
      let at = start.a;
      if (at >= a.length && start.bLen > 0) {
        // Something was appended: a new function needs no old one as context.
        at = b.slice(start.b, start.b + start.bLen).some(isFunc) ? -1 : a.length - 1;
      }
      if (at < 0) break;
      let f = at;
      while (f >= 0 && !(f < a.length && isFunc(a[f]!))) f--;
      if (f >= 0) while (f > 0 && !isEmpty(a[f - 1]!) && !isFunc(a[f - 1]!)) f--;
      const top = Math.max(f, 0);
      if (top >= a0) break;
      b0 = Math.max(b0 - (a0 - top), 0);
      a0 = top;
      // Earlier ignored changes that now fall inside have to be shown, with their function.
      while (i > 0 && changes[i - 1]!.a + changes[i - 1]!.aLen > a0 && !(out.length && changes[i - 1]!.a < prevEnd)) {
        start = changes[--i]!;
        b0 = start.b - (start.a - a0);
        again = true;
      }
    }
    let a1 = 0;
    let b1 = 0;
    for (;;) {
      const c = changes[last]!;
      const ea = c.a + c.aLen;
      const eb = c.b + c.bLen;
      let tail = Math.min(o.context, a.length - ea, b.length - eb);
      a1 = ea + tail;
      b1 = eb + tail;
      if (!o.functionContext) break;
      let f = ea;
      while (f < a.length && !isFunc(a[f]!)) f++;
      if (f < a.length) while (f > 0 && isEmpty(a[f - 1]!)) f--;
      if (f > a1) {
        tail = f - ea;
        b1 = Math.min(eb + tail, b.length);
        a1 = f;
      }
      const next = changes[last + 1];
      if (!next) break;
      const from = Math.min(next.a, a.length - 1);
      let g = from;
      while (g >= 0 && !isFunc(a[g]!)) g--;
      if (from - o.context <= a1 || g <= a1) {
        last++;
        continue;
      }
      break;
    }

    // Name the function the hunk is in: the last one that starts above it.
    for (let k = a0 - 1; k > looked; k--) {
      const t = k < a.length ? funcText(a[k]!, o.func) : null;
      if (t !== null) {
        func = t;
        break;
      }
    }
    looked = Math.max(looked, a0 - 1);
    out.push({ a0, a1, b0, b1, changes: changes.slice(i, last + 1), func });
    prevEnd = a1;
    i = last + 1;
  }
  return out;
}

/** Only what lies in some ranges of the new text, or of the old one if the hunks are reversed; one hunk for each in which something changed. */
export function cutHunks(hunks: readonly Hunk[], ranges: readonly LineRange[], reversed = false): Hunk[] {
  if (reversed) return cutHunks(hunks.map(turned), ranges).map(turned);
  const out: Hunk[] = [];
  for (const h of hunks) {
    for (const r of ranges) {
      const b0 = Math.max(r.from, h.b0);
      const b1 = Math.min(r.to, h.b1);
      if (b0 >= b1) continue;
      const cut = clip(h, b0, b1);
      if (cut) out.push(cut);
    }
  }
  return out;
}

function turned(h: Hunk): Hunk {
  const changes = h.changes.map(({ a, aLen, b, bLen }) => ({ a: b, aLen: bLen, b: a, bLen: aLen }));
  return { a0: h.b0, a1: h.b1, b0: h.a0, b1: h.a1, changes, func: h.func, ...(h.range === undefined ? {} : { range: h.range.replace(/-(\S+) \+(\S+)/, "-$2 +$1") }) };
}

function clip(h: Hunk, b0: number, b1: number): Hunk | null {
  const changes: Change[] = [];
  let a0 = h.a0 + b0 - h.b0;
  let a1 = h.a0 + b1 - h.b0;
  for (const c of h.changes) {
    const end = c.b + c.bLen;
    const shift = c.a + c.aLen - end;
    // Lines removed at the border are part of it.
    const whole = c.b >= b0 && c.b <= b1;
    const from = Math.max(c.b, b0);
    const to = Math.min(end, b1);
    if (whole ? c.aLen > 0 || from < to : from < to) changes.push(whole ? { ...c, bLen: Math.max(to - from, 0) } : { a: c.a + c.aLen, aLen: 0, b: from, bLen: to - from });
    if (c.b < b0) a0 = Math.max(b0, end) + shift;
    if (c.b <= b1) a1 = Math.max(b1, end) + shift;
  }
  if (!changes.length) return null;
  const old = h.a0 === h.a1 ? a0 : a0 + 1;
  return { a0, a1, b0, b1, changes, func: h.func, range: `@@ -${old},${a1 - a0} +${b0 + 1},${b1 - b0} @@` };
}

/** "@@ -1,3 +1,4 @@" for a hunk. */
export function hunkRange(h: { a0: number; a1: number; b0: number; b1: number; range?: string }): string {
  if (h.range !== undefined) return h.range;
  const one = (from: number, to: number): string => {
    const len = to - from;
    return `${len === 0 ? from : from + 1}${len === 1 ? "" : `,${len}`}`;
  };
  return `@@ -${one(h.a0, h.a1)} +${one(h.b0, h.b1)} @@`;
}
