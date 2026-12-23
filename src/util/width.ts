import { isSpaceCode, type BStr } from "./bytes.js";

/** Terminal columns taken by UTF-8 text, and cutting, padding and wrapping that count in columns. */

const WIDE_RANGES =
  "1100-115f 231a-231b 2329-232a 23e9-23ec 23f0 23f3 25fd-25fe 2614-2615 2630-2637 2648-2653 267f 268a-268f 2693 26a1 26aa-26ab 26bd-26be 26c4-26c5 26ce " +
  "26d4 26ea 26f2-26f3 26f5 26fa 26fd 2705 270a-270b 2728 274c 274e 2753-2755 2757 2795-2797 27b0 27bf 2b1b-2b1c 2b50 2b55 2e80-2e99 2e9b-2ef3 2f00-2fd5 " +
  "2ff0-3029 302e-303e 3041-3096 309b-30ff 3105-312f 3131-318e 3190-31e5 31ef-321e 3220-3247 3250-a48c a490-a4c6 a960-a97c ac00-d7a3 f900-faff fe10-fe19 " +
  "fe30-fe52 fe54-fe66 fe68-fe6b ff01-ff60 ffe0-ffe6 16fe0-16fe3 16ff0-16ff6 17000-18cda 18cff-18d20 18d80-18df2 18e00-19191 191a0-191d2 1aff0-1aff3 " +
  "1aff5-1affb 1affd-1affe 1b000-1b128 1b132 1b150-1b152 1b155 1b164-1b168 1b170-1b2fb 1d300-1d356 1d360-1d376 1f004 1f0cf 1f18e 1f191-1f19a 1f1ae " +
  "1f200-1f202 1f210-1f23b 1f240-1f248 1f250-1f251 1f260-1f265 1f300-1f320 1f32d-1f335 1f337-1f37c 1f37e-1f393 1f3a0-1f3ca 1f3cf-1f3d3 1f3e0-1f3f0 1f3f4 " +
  "1f3f8-1f43e 1f440 1f442-1f4fc 1f4ff-1f53d 1f54b-1f54e 1f550-1f567 1f57a 1f595-1f596 1f5a4 1f5fb-1f64f 1f680-1f6c5 1f6cc 1f6d0-1f6d2 1f6d5-1f6d9 " +
  "1f6dc-1f6df 1f6eb-1f6ec 1f6f4-1f6fc 1f7da 1f7e0-1f7eb 1f7f0 1f90c-1f93a 1f93c-1f945 1f947-1f9ff 1fa70-1fa7c 1fa80-1fac6 1fac8 1facc-1fadd 1fadf-1faeb " +
  "1faef-1fafa 20000-2fffd 30000-3fffd";

let wide: Uint32Array | null = null;
function isWide(cp: number): boolean {
  if (cp < 0x1100) return false;
  if (!wide) {
    const flat: number[] = [];
    for (const r of WIDE_RANGES.split(" ")) {
      const [a, b] = r.split("-");
      flat.push(parseInt(a!, 16), parseInt(b ?? a!, 16));
    }
    wide = Uint32Array.from(flat);
  }
  let lo = 0;
  let hi = wide.length / 2 - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (cp < wide[mid * 2]!) hi = mid - 1;
    else if (cp > wide[mid * 2 + 1]!) lo = mid + 1;
    else return true;
  }
  return false;
}

// Marks and format characters, medial Hangul, and marks newer than some runtimes know.
const ZERO = /^[\p{Mn}\p{Me}\p{Cf}\u1160-\u11ff\u05c8\u05c9\u0b53\u0b54\u1ade\u1adf\u1aec-\u1af0\u{10ecb}-\u{10ecf}\u{10ef0}-\u{10ef9}\u{11df0}\u{1d127}\u{1d128}\u{1d25b}\u{1d25c}]$/u;

function widthOf(cp: number): number {
  if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) return 0;
  if (cp < 0x300) return 1;
  if (isWide(cp)) return 2;
  return ZERO.test(String.fromCodePoint(cp)) ? 0 : 1;
}

/** Decodes the character at `i`: code point and length in bytes. Null when it is not valid UTF-8. */
export function charAt(s: BStr, i: number): { cp: number; len: number } | null {
  const c = s.charCodeAt(i);
  if (c < 0x80) return { cp: c, len: 1 };
  const len = c >= 0xc2 && c < 0xe0 ? 2 : c >= 0xe0 && c < 0xf0 ? 3 : c >= 0xf0 && c < 0xf5 ? 4 : 0;
  if (!len || i + len > s.length) return null;
  let cp = c & (0x7f >> len);
  for (let k = 1; k < len; k++) {
    const d = s.charCodeAt(i + k);
    if ((d & 0xc0) !== 0x80) return null;
    cp = (cp << 6) | (d & 0x3f);
  }
  if ((len === 3 && cp < 0x800) || (len === 4 && cp < 0x10000) || cp > 0x10ffff || (cp >= 0xd800 && cp < 0xe000) || cp === 0xfffe || cp === 0xffff) return null;
  return { cp, len };
}

/** Length of a color sequence starting at `i`, or 0. */
export function escapeLength(s: BStr, i: number): number {
  if (s.charCodeAt(i) !== 27 || s[i + 1] !== "[") return 0;
  let j = i + 2;
  while (j < s.length && (s[j] === ";" || (s[j]! >= "0" && s[j]! <= "9"))) j++;
  return s[j] === "m" ? j + 1 - i : 0;
}

const PRINTABLE = /^[ -~]*$/;

/** Columns `s` takes on a terminal. Text that is not UTF-8 counts one per byte. */
export function displayWidth(s: BStr, skipEscapes = true): number {
  if (PRINTABLE.test(s)) return s.length;
  let w = 0;
  for (let i = 0; i < s.length; ) {
    const e = skipEscapes ? escapeLength(s, i) : 0;
    if (e) {
      i += e;
      continue;
    }
    const c = charAt(s, i);
    if (!c) return s.length;
    w += widthOf(c.cp);
    i += c.len;
  }
  return w;
}

export type Cut = "left" | "middle" | "right";

/** Shorten text that is wider than `width` columns, leaving ".." where something was removed. */
export function truncate(s: BStr, width: number, where: Cut): BStr {
  const total = displayWidth(s);
  if (total <= width) return s;
  const from = where === "left" ? 0 : where === "right" ? Math.max(width - 2, 0) : Math.max(Math.floor(width / 2) - 1, 0);
  const to = from + total - (width - 2);
  let out = "";
  let col = 0;
  let marked = false;
  for (let i = 0; i < s.length; ) {
    const e = escapeLength(s, i);
    if (e) {
      out += s.slice(i, i + e);
      i += e;
      continue;
    }
    const c = charAt(s, i);
    if (!c) return s;
    const w = widthOf(c.cp);
    // Control and combining characters stay whatever happens around them.
    if (w > 0 && col >= from && col < to) {
      if (!marked) out += "..";
      marked = true;
    } else out += s.slice(i, i + c.len);
    col += w;
    i += c.len;
  }
  return out;
}

const isBlank = (c: string | undefined): boolean => c !== undefined && isSpaceCode(c.charCodeAt(0));

/** Put `first` before the first line and `rest` before the others. */
export function indentText(text: BStr, first: number, rest: number): BStr {
  let out = "";
  let pad = " ".repeat(Math.max(first, 0));
  for (let at = 0; at < text.length; ) {
    let e = text.indexOf("\n", at);
    e = e < 0 ? text.length : e + 1;
    out += pad + text.slice(at, e);
    at = e;
    pad = " ".repeat(Math.max(rest, 0));
  }
  return out;
}

/**
 * Fill paragraphs to `width` columns. Lines that start with something other
 * than a letter or digit keep their break. A negative `first` says how much of
 * the first line is already used; width 0 only indents.
 */
export function wrapText(text: BStr, first: number, rest: number, width: number): BStr {
  if (width <= 0) return indentText(text, first, rest);
  return wrap(text, first, rest, width, true) ?? wrap(text, first, rest, width, false)!;
}

function wrap(text: BStr, first: number, rest: number, width: number, utf8: boolean): BStr | null {
  let out = "";
  let indent = Math.max(first, 0);
  let col = Math.abs(first);
  /** Start of what is not written yet. */
  let start = 0;
  /** Where the line can be broken, or -1. */
  let gap = first < 0 ? 0 : -1;
  let fresh = first >= 0;
  let i = 0;
  const breakAt = (p: number): void => {
    out += "\n";
    i = start = p + (isBlank(text[p]) ? 1 : 0);
    gap = -1;
    col = indent = rest;
    fresh = true;
  };
  for (;;) {
    const e = escapeLength(text, i);
    if (e) {
      i += e;
      continue;
    }
    const c = text[i];
    if (c !== undefined && !isBlank(c)) {
      const ch = utf8 ? charAt(text, i) : { cp: 32, len: 1 };
      if (!ch) return null;
      col += widthOf(ch.cp);
      i += ch.len;
      continue;
    }
    if (col > width && gap >= 0) {
      breakAt(gap);
      continue;
    }
    if (c === undefined && i === start) return out;
    if (fresh) out += " ".repeat(Math.max(indent, 0));
    fresh = false;
    out += text.slice(start, i);
    if (c === undefined) return out;
    start = gap = i;
    if (c === "\t") col |= 7;
    else if (c === "\n") {
      const next = text[i + 1];
      if (next === "\n") {
        out += "\n";
        breakAt(i + 1);
        continue;
      }
      if (next === undefined || !/[A-Za-z0-9]/.test(next)) {
        breakAt(i + 1);
        continue;
      }
      out += " ";
      start = gap = i + 1;
    }
    col++;
    i++;
  }
}

/** Whether all of it is well-formed UTF-8. */
export function isUtf8(s: BStr): boolean {
  return wellFormed(s) === s;
}

/** The text up to the first byte that is not well-formed UTF-8. */
export function wellFormed(s: BStr): BStr {
  if (!/[\x80-\xff]/.test(s)) return s;
  for (let i = 0; i < s.length; ) {
    const c = charAt(s, i);
    if (!c) return s.slice(0, i);
    i += c.len;
  }
  return s;
}
