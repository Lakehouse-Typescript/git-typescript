import type { Oid } from "../objects/hash.js";
import type { RevisionQuery } from "./rev-list.js";
import type { Entry } from "./walk.js";

export interface BisectCandidate {
  oid: Oid;
  parents: readonly Oid[];
  /** Changed nothing of interest: neither counted nor chosen. */
  same?: boolean;
}

export interface Midpoint {
  oid: Oid;
  /** Commits it leads to, itself included. */
  reaches: number;
  /** The commits that are ruled out whatever a test of it says. */
  distance: number;
}

/** What to test when some commits cannot be. */
export interface SkippingChoice {
  pick: Midpoint | null;
  /** The one that would tell most. */
  best: Midpoint | null;
  /** Best first. */
  skipped: Oid[];
}

/** The example generator of the C standard, with one step from the seed. */
function pseudoRandom(seed: number): number {
  return ((Math.imul(seed, 1103515245) + 12345) >>> 16) & 0x7fff;
}

/**
 * How much the test of each commit would tell. The list has everything that may
 * be to blame, newest first; parents outside of it do not count.
 */
export class Bisection {
  /** Commits that count. */
  readonly all: number;
  private readonly parents: number[][];
  private readonly reaches: Int32Array;
  private readonly stamps: Int32Array;
  private stamp = 0;

  constructor(private readonly list: readonly BisectCandidate[]) {
    const at = new Map(list.map((c, i) => [c.oid, i]));
    this.parents = list.map((c) => c.parents.flatMap((p) => at.get(p) ?? []));
    this.all = list.reduce((n, c) => (c.same ? n : n + 1), 0);
    this.reaches = new Int32Array(list.length);
    this.stamps = new Int32Array(list.length);
  }

  /** The commits that a query finds. */
  static of(query: RevisionQuery): Bisection {
    let found: Entry[] = [];
    query.settings.limited = true;
    query.extraHooks = { collected: (list) => ((found = list), []) };
    for (const _ of query.walk());
    return Bisection.among(found);
  }
  static among(entries: readonly Entry[]): Bisection {
    return new Bisection(entries.map((e) => ({ oid: e.node.oid, parents: e.parents, same: e.unchanged })));
  }

  /** The commit to test next, null when there is nothing left. */
  best(): Midpoint | null {
    const middle = this.count(true);
    if (middle >= 0) return this.point(middle);
    let best: Midpoint | null = null;
    for (let i = this.list.length - 1; i >= 0; i--) {
      if (this.list[i]!.same) continue;
      const p = this.point(i);
      if (!best || p.distance > best.distance) best = p;
    }
    return best ?? this.lastResort();
  }

  /** All that can be tested, most useful first. */
  ranked(): Midpoint[] {
    this.count(false);
    const out: Midpoint[] = [];
    this.list.forEach((c, i) => !c.same && out.push(this.point(i)));
    return out.sort((a, b) => b.distance - a.distance || (a.oid < b.oid ? -1 : 1));
  }

  /**
   * The commit to test next when some were skipped. What is close to a commit
   * that cannot be tested often cannot be either, so unless the best one is fine
   * any other may come up, the better ones more often.
   */
  bestExcept(cannot: ReadonlySet<Oid>): SkippingChoice {
    if (!cannot.size) {
      const pick = this.best();
      return { pick, best: pick, skipped: [] };
    }
    const all = this.ranked();
    if (!all.length && this.list.length) all.push(this.lastResort()!);
    const best = all[0] ?? null;
    if (best && !cannot.has(best.oid)) return { pick: best, best, skipped: [] };
    const free = all.filter((m) => !cannot.has(m.oid));
    const skipped = all.filter((m) => cannot.has(m.oid)).map((m) => m.oid);
    const r = pseudoRandom(free.length);
    const at = Math.floor((Math.floor((free.length * r) / 0x8000) * Math.floor(Math.sqrt(r))) / Math.floor(Math.sqrt(0x8000)));
    return { pick: free[at] ?? null, best, skipped };
  }

  /** Without a single one that counts, something still has to be named. */
  private lastResort(): Midpoint | null {
    return this.list.length ? this.point(this.list.length - 1) : null;
  }

  private point(i: number): Midpoint {
    const reaches = this.reaches[i]!;
    return { oid: this.list[i]!.oid, reaches, distance: Math.min(reaches, this.all - reaches) };
  }

  /** Count what each commit reaches. With `stop`, end at the first one near the middle and return it. */
  private count(stop: boolean): number {
    const { parents, reaches, list } = this;
    const own = (i: number): number => (list[i]!.same ? 0 : 1);
    const last = list.length - 1;
    reaches.fill(-1);
    for (let i = last; i >= 0; i--) if (!parents[i]!.length) reaches[i] = own(i);
    for (let i = last; i >= 0; i--) {
      if (parents[i]!.length < 2) continue;
      reaches[i] = this.reach(i);
      if (stop && this.halfway(i)) return i;
    }
    for (let more = true; more; ) {
      more = false;
      for (let i = last; i >= 0; i--) {
        if (reaches[i]! >= 0) continue;
        const below = reaches[parents[i]![0]!]!;
        if (below < 0) {
          more = true;
          continue;
        }
        reaches[i] = below + own(i);
        if (stop && this.halfway(i)) return i;
      }
    }
    return -1;
  }

  private halfway(i: number): boolean {
    if (this.list[i]!.same) return false;
    const off = Math.abs(2 * this.reaches[i]! - this.all);
    return off <= 1 || off < Math.floor(this.all / 1024);
  }

  private reach(from: number): number {
    const { stamps, parents, list } = this;
    const stamp = ++this.stamp;
    const todo = [from];
    stamps[from] = stamp;
    let n = 0;
    while (todo.length) {
      const i = todo.pop()!;
      if (!list[i]!.same) n++;
      for (const p of parents[i]!) {
        if (stamps[p] === stamp) continue;
        stamps[p] = stamp;
        todo.push(p);
      }
    }
    return n;
  }
}

/** Roughly how many more tests it takes to find one among `n` commits. */
export function bisectSteps(n: number): number {
  return n < 3 ? 0 : Math.floor(Math.log2(3 * n)) - 2;
}
