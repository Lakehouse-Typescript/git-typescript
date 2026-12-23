import type { BStr } from "../util/bytes.js";

/** Ways to cut text into the words that word diffs compare. */

export interface Word {
  from: number;
  to: number;
}

/** Finds the words of a text; whatever lies between them is ignored when comparing. */
export type Splitter = (text: BStr) => Word[];

const RUN = /[^\t\n\r ]+/g;

export const byBlanks: Splitter = (text) => {
  const out: Word[] = [];
  RUN.lastIndex = 0;
  for (let m = RUN.exec(text); m; m = RUN.exec(text)) out.push({ from: m.index, to: RUN.lastIndex });
  return out;
};

/** Words are what the pattern matches. A match across lines ends with the first of them. */
export function byPattern(re: RegExp): Splitter {
  return (text) => {
    const out: Word[] = [];
    for (let at = 0; at < text.length; ) {
      re.lastIndex = at;
      const m = re.exec(text);
      if (!m) break;
      const nl = m[0].indexOf("\n");
      const to = m.index + (nl < 0 ? m[0].length : nl);
      if (to > m.index) out.push({ from: m.index, to });
      at = Math.max(to, m.index + 1);
    }
    return out;
  };
}

const isBlank = (c: number): boolean => c === 32 || (c >= 9 && c <= 13);

/** The longest of several kinds of words, an operator, or any other single character. The patterns must be sticky. */
export function bySyntax(kinds: readonly RegExp[], operators = ""): Splitter {
  const byFirst = new Map<number, BStr[]>();
  for (const o of operators.split(" ").sort((a, b) => b.length - a.length)) {
    const list = byFirst.get(o.charCodeAt(0));
    if (list) list.push(o);
    else byFirst.set(o.charCodeAt(0), [o]);
  }
  const lengthAt = (text: BStr, at: number, c: number): number => {
    let n = 0;
    for (const re of kinds) {
      re.lastIndex = at;
      if (re.test(text)) n = Math.max(n, re.lastIndex - at);
    }
    for (const o of byFirst.get(c) ?? []) {
      if (o.length <= n) break;
      if (text.startsWith(o, at)) return o.length;
    }
    if (n > 0 || isBlank(c)) return n;
    n = 1;
    if (c >= 0xc0) while ((text.charCodeAt(at + n) & 0xc0) === 0x80) n++;
    return n;
  };
  return (text) => {
    const out: Word[] = [];
    for (let at = 0; at < text.length; ) {
      const c = text.charCodeAt(at);
      // Some languages count carriage returns and the like as part of a word.
      const n = c === 32 || c === 9 || c === 10 ? 0 : lengthAt(text, at, c);
      if (n === 0) {
        at++;
        continue;
      }
      let to = at + n;
      const nl = text.indexOf("\n", at);
      if (nl >= 0 && nl < to) to = nl;
      out.push({ from: at, to });
      at = to;
    }
    return out;
  };
}
