import type { BStr } from "../util/bytes.js";

/** Whether an encoding name means UTF-8; none given does too. */
export function isUtf8Name(name: BStr | null): boolean {
  return name === null || name === "" || /^utf-?8$/i.test(name);
}

/** Length of the valid UTF-8 sequence at `i`, or 0. Noncharacters and surrogates do not count. */
function sequence(s: BStr, i: number): number {
  const c = s.charCodeAt(i);
  if (c < 0x80) return 1;
  const n = c >= 0xc2 && c < 0xe0 ? 2 : c >= 0xe0 && c < 0xf0 ? 3 : c >= 0xf0 && c < 0xf5 ? 4 : 0;
  if (n === 0 || i + n > s.length) return 0;
  let v = c & (0xff >> (n + 1));
  for (let k = 1; k < n; k++) {
    const d = s.charCodeAt(i + k);
    if ((d & 0xc0) !== 0x80) return 0;
    v = (v << 6) | (d & 0x3f);
  }
  if ((n === 3 && v < 0x800) || (n === 4 && (v < 0x10000 || v > 0x10ffff))) return 0;
  if ((v & 0x1ff800) === 0xd800 || (v & 0xfffe) === 0xfffe || (v >= 0xfdd0 && v <= 0xfdef)) return 0;
  return n;
}

/** Read bytes that are not valid UTF-8 as Latin-1. */
export function fixUtf8(s: BStr): BStr {
  let out = "";
  let from = 0;
  for (let i = 0; i < s.length; ) {
    const n = sequence(s, i);
    if (n) {
      i += n;
      continue;
    }
    const c = s.charCodeAt(i);
    out += s.slice(from, i) + String.fromCharCode(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
    from = ++i;
  }
  return from === 0 ? s : out + s.slice(from);
}
