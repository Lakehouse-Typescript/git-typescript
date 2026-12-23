import type { BStr } from "../util/bytes.js";
import { displayWidth, wrapText } from "../util/width.js";

/** Mail headers for commits: RFC 2047 encoding, quoting and folding. */

const LINE = 78;
const ENCODED_LINE = 76;

export const nonAscii = (s: BStr): boolean => /[\x80-\xff]/.test(s);
/** Text that a mail reader would otherwise misread. */
const mustEncode = (s: BStr): boolean => /[\x80-\xff\n]|=\?/.test(s);

/** One character, or one byte where the text is not UTF-8. */
function* units(s: BStr, utf8: boolean): Generator<BStr> {
  for (let i = 0; i < s.length; ) {
    const c = s.charCodeAt(i);
    let n = !utf8 || c < 0xc0 ? 1 : c < 0xe0 ? 2 : c < 0xf0 ? 3 : 4;
    for (let k = 1; k < n; k++) {
      if ((s.charCodeAt(i + k) & 0xc0) !== 0x80) {
        n = 1;
        break;
      }
    }
    yield s.slice(i, i + n);
    i += n;
  }
}

/** Quoted-printable words, folded so that no line exceeds 76 columns. `used` is what stands on the line already. */
function encodeWords(text: BStr, charset: BStr, plain: RegExp, used: number): BStr {
  const open = `=?${charset}?q?`;
  let out = open;
  let col = used + open.length;
  for (const u of units(text, /^utf-?8$/i.test(charset))) {
    const e = u.length === 1 && plain.test(u) ? u : [...u].map((c) => "=" + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")).join("");
    if (col + e.length + 2 > ENCODED_LINE) {
      out += "?=\n " + open;
      col = 1 + open.length;
    }
    out += e;
    col += e.length;
  }
  return out + "?=";
}

const lastLine = (s: BStr): number => displayWidth(s.slice(s.lastIndexOf("\n") + 1));

/** Break at blanks so that lines stay within `width`; continuation lines start with a space. */
function fold(text: BStr, used: number, width: number): BStr {
  return wrapText(text, -used, 1, width);
}

/** `From: Name <address>`, without the newline. */
export function mailbox(header: BStr, name: BStr, email: BStr, charset: BStr, encode = true): BStr {
  let shown: BStr;
  const lead = header + ": ";
  if (encode && mustEncode(name)) shown = lead + encodeWords(name, charset, /[A-Za-z0-9!*+\-/]/, lead.length);
  else {
    const text = /[()<>[\]:;@\\,."]/.test(name) ? `"${name.replace(/["\\]/g, "\\$&")}"` : name;
    shown = lead + fold(text, lead.length, LINE);
  }
  return shown + (lastLine(shown) + email.length + 3 > LINE ? "\n" : "") + ` <${email}>`;
}

/** `Subject: ` with a prefix such as "[PATCH] ". */
export function subjectHeader(prefix: BStr, subject: BStr, charset: BStr, encode = true): BStr {
  const lead = "Subject: " + prefix;
  if (subject === "") return lead.replace(/ $/, "");
  if (encode && mustEncode(subject)) return lead + encodeWords(subject, charset, /[\x21-\x3c\x3e\x40-\x5e\x60-\x7e]/, lead.length);
  return lead + fold(subject, lead.length, LINE);
}

export function mimeHeaders(charset: BStr): BStr {
  return `MIME-Version: 1.0\nContent-Type: text/plain; charset=${charset}\nContent-Transfer-Encoding: 8bit\n`;
}
