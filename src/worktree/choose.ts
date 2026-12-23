import type { BStr } from "../util/bytes.js";

/** Picking items from numbered lists by typing. */

const lower = (s: BStr): BStr => s.replace(/[A-Z]+/g, (x) => x.toLowerCase());

/** Index of the only name that starts with `text`, in upper or lower case; -1 when there is none or several. */
export function byPrefix(names: readonly BStr[], text: BStr): number {
  text = lower(text);
  const all = names.map(lower);
  const first = all.findIndex((n) => n.startsWith(text));
  return first >= 0 && all.some((n, i) => i > first && n.startsWith(text)) ? -1 : first;
}

/**
 * Apply one line such as "1 3-5,-4 foo *" to a selection: numbers from 1,
 * ranges, unique prefixes, "*" for all, and "-" in front to take back.
 * Returns the words that make no sense.
 */
export function applyChoice(line: BStr, names: readonly BStr[], chosen: boolean[]): BStr[] {
  const bad: BStr[] = [];
  for (const word of line.split(/[ \t,]+/)) {
    if (word === "") continue;
    const on = word[0] !== "-";
    const text = on ? word : word.slice(1);
    let from: number;
    let to: number;
    const m = /^(\d+)(-?)(\d*)$/.exec(text);
    if (text === "*") [from, to] = [1, names.length];
    else if (m) {
      from = Number(m[1]);
      to = m[2] === "" ? from : m[3] === "" ? names.length : Number(m[3]);
    } else from = to = byPrefix(names, text) + 1;
    if (from < 1 || from > names.length || to < from || to > names.length) {
      bad.push(text);
      continue;
    }
    for (let i = from; i <= to; i++) chosen[i - 1] = on;
  }
  return bad;
}
