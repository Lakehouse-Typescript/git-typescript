import type { BStr } from "../util/bytes.js";
import { reencode, sameEncoding } from "../worktree/convert.js";

/** Text as mails carry it: base64, quoted-printable and encoded words in headers. */

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64 = new Int8Array(256).fill(-1);
for (let i = 0; i < 64; i++) BASE64[ALPHABET.charCodeAt(i)] = i;

/** Characters outside the alphabet do not count, padding is one of them. */
export function decodeBase64(s: BStr): BStr {
  let out = "";
  let bits = 0;
  let held = 0;
  for (let i = 0; i < s.length; i++) {
    const v = BASE64[s.charCodeAt(i)]!;
    if (v < 0) continue;
    held = ((held << 6) | v) & 0xffff;
    bits += 6;
    if (bits >= 8) out += String.fromCharCode((held >> (bits -= 8)) & 255);
  }
  return out;
}

/** In a header "_" stands for a blank. A "=" that ends the text joins it with what follows. */
export function decodeQuoted(s: BStr, inHeader: boolean): BStr {
  if (inHeader) s = s.replace(/_/g, " ");
  return s.replace(/=(\n|$|[0-9a-fA-F]{2})/g, (_, code: string) => (code.length === 2 ? String.fromCharCode(parseInt(code, 16)) : ""));
}

export class CharsetError extends Error {
  constructor(
    readonly from: BStr,
    readonly to: BStr,
  ) {
    super(`cannot convert from ${from} to ${to}`);
  }
}

/** `to` is null when nothing is to be converted. */
export function convertText(s: BStr, from: BStr, to: BStr | null): BStr {
  if (to === null || from === "" || sameEncoding(from, to)) return s;
  // Stray characters around the name of a charset are not rare.
  const r = reencode(s, from.replace(/[^\w.,:/-]/g, ""), to);
  if (r === null) throw new CharsetError(from, to);
  return r;
}

/** The value of a header without its encoded words, how many there were; no text when one of them makes no sense. */
export function decodeWords(s: BStr, to: BStr | null): { text: BStr | null; words: number } {
  let out = "";
  let words = 0;
  let at = 0;
  for (let start; (start = s.indexOf("=?", at)) >= 0; ) {
    const between = s.slice(at, start);
    // Blanks between two encoded words are only there to keep them apart.
    if (at === 0 || /[^ \t\n\r]/.test(between)) out += between;
    const word = /^=\?([^?]*)\?([bqBQ])\?/.exec(s.slice(start));
    const end = word ? s.indexOf("?=", start + word[0].length) : -1;
    if (!word || end < 0) return { text: null, words };
    const text = s.slice(start + word[0].length, end);
    out += convertText(/q/i.test(word[2]!) ? decodeQuoted(text, true) : decodeBase64(text), word[1]!, to);
    at = end + 2;
    words++;
  }
  return { text: out + s.slice(at), words };
}
