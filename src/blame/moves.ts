import { diffLines, type XdiffOptions } from "../diff/xdiff.js";
import type { BStr } from "../util/bytes.js";
import { part, type Entry, type Origin } from "./origin.js";

/** Lines `at` to `at + count` of an entry stand at `from` in another file. */
export interface Copy {
  at: number;
  count: number;
  from: number;
  source: Origin;
  score: number;
}

/** The text that is blamed. */
export class FinalText {
  /** Letters and digits before each line. */
  private readonly before: Uint32Array;

  constructor(readonly lines: readonly BStr[]) {
    this.before = new Uint32Array(lines.length + 1);
    lines.forEach((l, i) => {
      let n = this.before[i]!;
      for (let k = 0; k < l.length; k++) {
        const c = l.charCodeAt(k);
        if ((c >= 97 && c <= 122) || (c >= 48 && c <= 57) || (c >= 65 && c <= 90)) n++;
      }
      this.before[i + 1] = n;
    });
  }

  /** How much some lines weigh: their letters and digits, and one for being there. */
  weight(line: number, count: number): number {
    return 1 + this.before[line + count]! - this.before[line]!;
  }
}

/** The heaviest piece of `e` that also is in `there`, or `best` if that is heavier still. */
export function findCopy(e: Entry, text: FinalText, source: Origin, there: readonly BStr[], opts: XdiffOptions, least: number, best: Copy | null = null): Copy | null {
  const mine = text.lines.slice(e.line, e.line + e.count);
  const same = (at: number, from: number, count: number): void => {
    if (count <= 0) return;
    const score = text.weight(e.line + at, count);
    if (best ? score >= best.score : score > least) best = { at, count, from, source, score };
  };
  let at = 0;
  let from = 0;
  for (const c of diffLines(there, mine, opts)) {
    same(at, from, c.b - at);
    at = c.b + c.bLen;
    from = c.a + c.aLen;
  }
  same(at, from, mine.length - at);
  return best;
}

/** Give a copied piece to where it came from. What is left of the entry comes back. */
export function cutOut(e: Entry, c: Copy): { taken: Entry; left: Entry[] } {
  const left: Entry[] = [];
  if (c.at > 0) left.push(part(e, 0, c.at));
  const end = c.at + c.count;
  if (end < e.count) left.push(part(e, end, e.count - end));
  return { taken: part(e, c.at, c.count, c.source, c.from), left };
}
