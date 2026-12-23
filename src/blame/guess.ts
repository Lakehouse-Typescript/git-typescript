import type { BStr } from "../util/bytes.js";

/** Lines this far from the place where a line is expected are looked at first. */
const REACH = 10;
/** What a pair counts at that place; one less for each line away from it. */
const FULL = 1000;
/** So much must be alike to take a line from anywhere else. */
const LIKE_ENOUGH = 10;

/** Pairs of neighbouring letters of a line, and how often they occur. Blanks and both ends count as one and the same letter. */
type Pairs = Map<number, number>;

function pairsOf(line: BStr): Pairs {
  const pairs: Pairs = new Map();
  let last = 0;
  for (let i = 0; i <= line.length; i++) {
    let c = i < line.length ? line.charCodeAt(i) : 0;
    if (c === 32 || c === 9 || c === 10 || c === 13) c = 0;
    else if (c >= 65 && c <= 90) c += 32;
    const pair = last * 256 + c;
    if (pair) pairs.set(pair, (pairs.get(pair) ?? 0) + 1);
    last = c;
  }
  return pairs;
}

function likeness(a: Pairs, b: Pairs): number {
  let n = 0;
  for (const [pair, count] of a) n += Math.min(count, b.get(pair) ?? 0);
  return n;
}

/** Tells which old lines the new ones of a rewritten file resemble. Each part of an old line is used once. */
export class Guesser {
  private readonly old: Pairs[];

  constructor(
    before: readonly BStr[],
    private readonly after: readonly BStr[],
  ) {
    this.old = before.map(pairsOf);
  }

  /** For `count` new lines from `to` on, which took the place of `gone` old ones at `from`: their numbers in the old file, or -1. */
  origins(from: number, gone: number, to: number, count: number): number[] {
    const now = this.after.slice(to, to + count).map(pairsOf);
    const out = this.settle(now, from, gone);
    return out.map((at, i) => (at < 0 ? this.anywhere(now[i]!, to + i) : at));
  }

  private use(old: number, now: Pairs): void {
    const left = this.old[old]!;
    for (const [pair, count] of now) if (left.has(pair)) left.set(pair, Math.max(0, left.get(pair)! - count));
  }

  /** The best matches that keep the order, surest first. */
  private settle(now: readonly Pairs[], from: number, gone: number): number[] {
    const out: number[] = now.map(() => -1);
    const pick = (first: number, end: number, lowest: number, highest: number): void => {
      let choice = -1;
      let origin = -1;
      let surest = 0;
      for (let i = first; i < end; i++) {
        const at = from + Math.floor(((2 * i + 1) * gone) / (2 * now.length));
        let best = 0;
        let second = 0;
        let where = -1;
        for (let k = Math.max(lowest, at - REACH); k <= Math.min(highest, at + REACH); k++) {
          const n = likeness(now[i]!, this.old[k]!) * (FULL - Math.abs(k - at));
          if (n > best) {
            second = best;
            best = n;
            where = k;
          } else if (n > second) second = n;
        }
        const sure = 2 * best - second;
        if (sure > surest) {
          surest = sure;
          choice = i;
          origin = where;
        }
      }
      if (choice < 0) return;
      out[choice] = origin;
      this.use(origin, now[choice]!);
      pick(first, choice, lowest, origin);
      pick(choice + 1, end, origin, highest);
    };
    pick(0, now.length, from, from + gone - 1);
    return out;
  }

  /** The line of the whole old file that is most alike, the nearest one if there are several. */
  private anywhere(now: Pairs, at: number): number {
    let best = LIKE_ENOUGH;
    let where = -1;
    this.old.forEach((old, k) => {
      const n = likeness(now, old);
      if (n > best || (n === best && (where < 0 || Math.abs(k - at) <= Math.abs(where - at)))) {
        best = n;
        where = k;
      }
    });
    return where;
  }
}
