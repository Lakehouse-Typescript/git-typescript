import type { BStr } from "./bytes.js";

const ESC: Record<number, string> = { 7: "a", 8: "b", 9: "t", 10: "n", 11: "v", 12: "f", 13: "r", 34: '"', 92: "\\" };
const NEEDS = /[\x00-\x1f"\\\x7f]/;
const NEEDS_HIGH = /[\x00-\x1f"\\\x7f-\xff]/;

/** C-style quoting body, without the surrounding quotes. */
export function cEscape(s: BStr, high = true): BStr {
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    const e = ESC[c];
    if (e) out += "\\" + e;
    else if (c < 32 || c === 127 || (high && c > 127)) out += "\\" + c.toString(8).padStart(3, "0");
    else out += s[i];
  }
  return out;
}

/** Path as git prints it: plain, or C-quoted when it holds unusual bytes. */
export function quotePath(s: BStr, quoteHigh = true): BStr {
  return (quoteHigh ? NEEDS_HIGH : NEEDS).test(s) ? `"${cEscape(s, quoteHigh)}"` : s;
}

export function needsQuote(s: BStr, quoteHigh = true): boolean {
  return (quoteHigh ? NEEDS_HIGH : NEEDS).test(s);
}

/** Reverse of quotePath for a string that begins with a double quote. */
export function unquoteC(s: BStr, at = 0): { value: BStr; end: number } | null {
  if (s[at] !== '"') return null;
  let out = "";
  let i = at + 1;
  for (;;) {
    if (i >= s.length) return null;
    const ch = s[i++]!;
    if (ch === '"') return { value: out, end: i };
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    const e = s[i++];
    switch (e) {
      case "a": out += "\x07"; break;
      case "b": out += "\b"; break;
      case "f": out += "\f"; break;
      case "n": out += "\n"; break;
      case "r": out += "\r"; break;
      case "t": out += "\t"; break;
      case "v": out += "\v"; break;
      case "\\": case '"': out += e; break;
      case "0": case "1": case "2": case "3": {
        const oct = s.slice(i - 1, i + 2);
        if (!/^[0-3][0-7]{2}$/.test(oct)) return null;
        out += String.fromCharCode(parseInt(oct, 8));
        i += 2;
        break;
      }
      default:
        return null;
    }
  }
}

/** Shell single-quoting; `!` is escaped too, for csh. */
export function shQuote(s: BStr): BStr {
  return "'" + s.replace(/['!]/g, (c) => `'\\${c}'`) + "'";
}

/** Quote only when the shell would otherwise read it differently. */
export function shQuotePretty(s: BStr): BStr {
  if (s === "") return "''";
  return /^[A-Za-z0-9+,\-./:=@_^]+$/.test(s) ? s : shQuote(s);
}

/** Undo shQuote for a list of space-separated words. Null when malformed. */
export function shDequoteList(s: BStr): BStr[] | null {
  const { words, end } = dequoteWords(s);
  return end === s.length ? words : null;
}

/** The same, up to the first thing that is no quoted word. */
export function shDequotePrefix(s: BStr): BStr[] {
  return dequoteWords(s).words;
}

function dequoteWords(s: BStr): { words: BStr[]; end: number } {
  const words: BStr[] = [];
  let end = 0;
  for (;;) {
    while (end < s.length && /[ \t\n\r]/.test(s[end]!)) end++;
    const m = /^'([^']*)'(?:\\['!]'[^']*')*(?=[ \t\n\r]|$)/.exec(s.slice(end));
    if (!m) return { words, end };
    words.push(m[0].slice(1, -1).replace(/'\\(['!])'/g, "$1"));
    end += m[0].length;
  }
}

/** Split a command line on whitespace, honouring quotes and backslashes. */
export function splitCommand(s: BStr): BStr[] | null {
  const out: BStr[] = [];
  let cur = "";
  let inWord = false;
  let quote = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (!quote && /[ \t\n\r]/.test(c)) {
      if (inWord) out.push(cur);
      cur = "";
      inWord = false;
    } else if (!quote && (c === "'" || c === '"')) {
      quote = c;
      inWord = true;
    } else if (c === quote) {
      quote = "";
    } else {
      if (c === "\\" && quote !== "'") {
        i++;
        if (i >= s.length) return null;
      }
      cur += s[i];
      inWord = true;
    }
  }
  if (quote) return null;
  if (inWord) out.push(cur);
  return out;
}

export function perlQuote(s: BStr): BStr {
  return "'" + s.replace(/['\\]/g, (c) => "\\" + c) + "'";
}
export function pythonQuote(s: BStr): BStr {
  return "'" + s.replace(/['\\\n]/g, (c) => (c === "\n" ? "\\n" : "\\" + c)) + "'";
}
export function tclQuote(s: BStr): BStr {
  const m: Record<string, string> = { "\f": "\\f", "\r": "\\r", "\n": "\\n", "\t": "\\t", "\v": "\\v" };
  return '"' + s.replace(/[[\]{}$\\"]/g, (c) => "\\" + c).replace(/[\f\r\n\t\v]/g, (c) => m[c]!) + '"';
}

/** What to start for a command that may hold shell syntax. */
export function shellArgv(argv: readonly BStr[]): BStr[] {
  if (!/[|&;<>()$`\\"' \t\n*?[#~=%]/.test(argv[0]!)) return [...argv];
  const cmd = argv.length > 1 ? `${argv[0]} "$@"` : argv[0]!;
  return ["/bin/sh", "-c", cmd, argv[0]!, ...argv.slice(1)];
}
