import type { BStr } from "../util/bytes.js";

/** Picking items from numbered lists by typing. */

export const PROMPT_HELP_ONE = `Prompt help:
1          - select a numbered item
foo        - select item based on unique prefix
           - (empty) select nothing
`;
export const PROMPT_HELP_MANY = `Prompt help:
1          - select a single item
3-5        - select a range of items
2-3,6-9    - select multiple ranges
foo        - select item based on unique prefix
-...       - unselect specified items
*          - choose all items
           - (empty) finish selecting
`;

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

/** Longest start of a name that is offered for typing. */
const LONGEST = 4;

/** For each name, the length of the shortest start that no other name has; 0 when that is too long or hard to type. */
export function uniquePrefixes(names: readonly BStr[]): number[] {
  const seen = new Map<BStr, number>();
  for (const n of names) for (let i = 1; i <= Math.min(n.length, LONGEST); i++) seen.set(n.slice(0, i), (seen.get(n.slice(0, i)) ?? 0) + 1);
  return names.map((n) => {
    for (let i = 1; i <= Math.min(n.length, LONGEST); i++) {
      const start = n.slice(0, i);
      if (seen.get(start) === 1) return /^(?![-0-9]|[*?]$)[^ \t\n\r,\x80-\xff]+$/.test(start) ? i : 0;
    }
    return 0;
  });
}
