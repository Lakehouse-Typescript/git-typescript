import type { Oid } from "../objects/hash.js";
import type { CommitNode, Repository } from "../repository.js";

/** Reachability questions over commits. Everything here takes commit ids, never tags. */

/** Newest first; equal dates keep the order they were added in. */
export class CommitQueue {
  private readonly heap: { node: CommitNode; seq: number }[] = [];
  private seq = 0;
  constructor(private readonly before: (a: CommitNode, b: CommitNode) => number = newestFirst) {}
  get size(): number {
    return this.heap.length;
  }
  private less(a: { node: CommitNode; seq: number }, b: { node: CommitNode; seq: number }): boolean {
    const c = this.before(a.node, b.node);
    return c !== 0 ? c < 0 : a.seq < b.seq;
  }
  push(node: CommitNode): void {
    const h = this.heap;
    const it = { node, seq: this.seq++ };
    let i = h.length;
    h.push(it);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!this.less(it, h[p]!)) break;
      h[i] = h[p]!;
      i = p;
    }
    h[i] = it;
  }
  peek(): CommitNode | null {
    return this.heap[0]?.node ?? null;
  }
  pop(): CommitNode | null {
    const h = this.heap;
    const top = h[0];
    if (!top) return null;
    const last = h.pop()!;
    if (h.length) {
      let i = 0;
      for (;;) {
        let c = 2 * i + 1;
        if (c >= h.length) break;
        if (c + 1 < h.length && this.less(h[c + 1]!, h[c]!)) c++;
        if (!this.less(h[c]!, last)) break;
        h[i] = h[c]!;
        i = c;
      }
      h[i] = last;
    }
    return top.node;
  }
  *[Symbol.iterator](): Generator<CommitNode> {
    for (const x of this.heap) yield x.node;
  }
}
export const newestFirst = (a: CommitNode, b: CommitNode): number => b.date - a.date;
const byGeneration = (a: CommitNode, b: CommitNode): number => (b.generation || Infinity) - (a.generation || Infinity) || b.date - a.date;
const P1 = 1;
const P2 = 2;
const BOTH = P1 | P2;
const STALE = 4;

/** Commits whose order is unknown come first: whatever lies below the known ones is known, too. */
const childrenFirst = (a: CommitNode, b: CommitNode): number => (a.order === b.order ? 0 : (b.order || Infinity) - (a.order || Infinity)) || b.date - a.date;

/** Paint ancestors of `one` and of `many`; commits reached from both are candidates. Nothing below `least` matters. */
function paint(repo: Repository, one: Oid, many: readonly Oid[], least = 0): { found: CommitNode[]; flags: Map<Oid, number> } {
  const flags = new Map<Oid, number>();
  if (!many.length) return { found: [repo.node(one)], flags };
  const q = new CommitQueue(childrenFirst);
  const queued = new Set<Oid>();
  /** Queued commits by what they were reached from, without stale ones. */
  const waiting = [0, 0, 0, 0];
  const count = (f: number, by: number): void => {
    if (!(f & STALE)) waiting[f & BOTH]! += by;
  };
  const mark = (oid: Oid, f: number): void => {
    const had = flags.get(oid) ?? 0;
    if ((had & f) === f) return;
    const now = had | f;
    flags.set(oid, now);
    if (queued.has(oid)) count(had, -1);
    else {
      q.push(repo.node(oid));
      queued.add(oid);
    }
    count(now, 1);
  };
  const found: CommitNode[] = [];
  mark(one, P1);
  for (const m of many) mark(m, P2);
  let steps = 0;
  for (;;) {
    const [, left, right, both] = waiting;
    if (!both && !left && !right) break;
    // Where no parent comes before a child, the sides cannot meet again once one of them is used up.
    if (!both && !(left && right) && q.peek()!.order) break;
    const c = q.pop()!;
    const f = flags.get(c.oid)!;
    queued.delete(c.oid);
    count(f, -1);
    steps++;
    if (c.order && c.order < least) break;
    if ((f & (BOTH | STALE)) === BOTH) found.push(c);
    for (const p of c.parents) mark(p, (f & BOTH) === BOTH ? BOTH | STALE : f & BOTH);
  }
  repo.ctx.trace.data("paint_down_to_common", "steps", steps);
  return { found: found.filter((c) => !(flags.get(c.oid)! & STALE)), flags };
}

/** Drop commits reachable from others in the list, keeping the order. */
export function reduceHeads(repo: Repository, oids: readonly Oid[]): Oid[] {
  const list = [...new Set(oids)];
  if (list.length < 2) return list;
  const redundant = new Set<Oid>();
  for (const a of list) {
    if (redundant.has(a)) continue;
    const others = list.filter((x) => x !== a && !redundant.has(x));
    if (!others.length) break;
    const { flags } = paint(repo, a, others);
    if ((flags.get(a)! & P2) !== 0) redundant.add(a);
    for (const o of others) if ((flags.get(o)! & P1) !== 0 && !redundant.has(a)) redundant.add(o);
  }
  return list.filter((x) => !redundant.has(x));
}

/** Best common ancestors of `one` and a hypothetical merge of `many`, newest first. */
export function mergeBasesMany(repo: Repository, one: Oid, many: readonly Oid[]): Oid[] {
  if (many.includes(one)) return [one];
  const { found } = paint(repo, one, many);
  const list = found.sort(newestFirst).map((c) => c.oid);
  return list.length > 1 ? reduceHeads(repo, list) : list;
}
export function mergeBases(repo: Repository, a: Oid, b: Oid): Oid[] {
  return mergeBasesMany(repo, a, [b]);
}
/** Common ancestors of all the commits taken together. */
export function octopusBases(repo: Repository, oids: readonly Oid[]): Oid[] {
  if (!oids.length) return [];
  let bases: Oid[] = [oids[0]!];
  for (const o of oids.slice(1)) {
    const next: Oid[] = [];
    for (const b of bases) for (const m of mergeBases(repo, o, b)) if (!next.includes(m)) next.push(m);
    bases = next;
  }
  return reduceHeads(repo, bases);
}

/** Whether `anc` is reachable from any of `from` (a commit reaches itself). */
export function isAncestor(repo: Repository, anc: Oid, from: Oid | readonly Oid[]): boolean {
  const tips = typeof from === "string" ? [from] : from;
  if (!tips.length) return false;
  if (tips.includes(anc)) return true;
  const a = repo.node(anc);
  const most = a.order || Infinity;
  if (tips.every((t) => (repo.node(t).order || Infinity) <= most && repo.node(t).order !== 0)) return false;
  const { flags } = paint(repo, anc, tips, a.order);
  return ((flags.get(anc) ?? 0) & P2) !== 0;
}

/** Numbers for commits that are higher than those of the parents they depend on. */
class Ranks {
  private readonly known = new Map<Oid, number>();
  constructor(
    private readonly repo: Repository,
    private readonly least: (c: CommitNode) => number,
    private readonly depends: (c: CommitNode, parent: CommitNode) => boolean,
  ) {}

  of(c: CommitNode): number {
    const { known, repo } = this;
    const got = known.get(c.oid);
    if (got !== undefined) return got;
    const stack = [{ node: c, at: 0, rank: this.least(c) }];
    for (;;) {
      const top = stack[stack.length - 1]!;
      const oid = top.node.parents[top.at];
      if (oid === undefined) {
        known.set(top.node.oid, top.rank);
        stack.pop();
        if (!stack.length) return top.rank;
        continue;
      }
      const parent = repo.node(oid);
      if (this.depends(top.node, parent)) {
        const rank = known.get(oid);
        if (rank === undefined) {
          stack.push({ node: parent, at: 0, rank: this.least(parent) });
          continue;
        }
        if (rank >= top.rank) top.rank = rank + 1;
      }
      top.at++;
    }
  }
}

/** Topological levels, worked out from whole histories where no commit-graph has them. */
export const topoLevels = (repo: Repository): Ranks => new Ranks(repo, (c) => c.generation || 1, (c) => !c.generation);
/** Dates, corrected for commits that claim to be no younger than their parents. */
const soundDates = (repo: Repository): Ranks => new Ranks(repo, (c) => c.date, (c, parent) => parent.date >= c.date);

const SLACK = 8;

export interface Distance {
  ahead: number;
  behind: number;
}

/** Commits only in `a`, and only in `b`. */
export function aheadBehind(repo: Repository, a: Oid, b: Oid): Distance {
  if (a === b) return { ahead: 0, behind: 0 };
  const dates = soundDates(repo);
  const deepestFirst = (x: CommitNode, y: CommitNode): number => (x.generation || y.generation ? byGeneration(x, y) : dates.of(y) - dates.of(x));
  const flags = new Map<Oid, number>([[a, P1], [b, P2]]);
  const waiting = new Set<Oid>([a, b]);
  const q = new CommitQueue(deepestFirst);
  q.push(repo.node(a));
  q.push(repo.node(b));
  /** Queued commits seen from one side only. */
  let single = 2;
  /** Commits still looked at when the walk seems to be over. */
  let slack = SLACK;
  /** The deepest commit that left the queue as such. */
  let deepest: CommitNode | null = null;
  // Late discoveries can turn counted commits into shared ones, so count at the end.
  const share = (from: Oid): void => {
    const todo = [from];
    while (todo.length) {
      const oid = todo.pop()!;
      if (waiting.has(oid)) single--;
      for (const p of repo.node(oid).parents) {
        const had = flags.get(p);
        if (had === undefined || had === BOTH) continue;
        flags.set(p, BOTH);
        todo.push(p);
      }
    }
  };
  for (;;) {
    const c = q.pop();
    if (!c) break;
    // Shared commits can still reach one of the others when dates are out of order.
    if (single > 0 || (deepest && deepestFirst(c, deepest) <= 0)) slack = SLACK;
    else if (--slack < 0) break;
    waiting.delete(c.oid);
    const f = flags.get(c.oid)!;
    if (f !== BOTH) {
      single--;
      if (!deepest || deepestFirst(c, deepest) > 0) deepest = c;
    }
    for (const p of c.parents) {
      const had = flags.get(p);
      const now = (had ?? 0) | f;
      if (had === now) continue;
      flags.set(p, now);
      if (had === undefined) {
        waiting.add(p);
        q.push(repo.node(p));
        if (now !== BOTH) single++;
      } else share(p);
    }
  }
  let ahead = 0;
  let behind = 0;
  for (const f of flags.values()) {
    if (f === P1) ahead++;
    else if (f === P2) behind++;
  }
  return { ahead, behind };
}

/** How far each of `tips` is from `base`, in one walk that does not depend on dates. */
export function distancesTo(repo: Repository, levels: Ranks, base: Oid, tips: Iterable<Oid>): Map<Oid, Distance> {
  const result = new Map<Oid, Distance>();
  for (const t of tips) result.set(t, { ahead: 0, behind: 0 });
  const list = [...result];
  const n = list.length;
  /** A bit for every tip that reaches a commit, then one for the base. Commits reached alike share the array. */
  const reached = new Map<Oid, Uint32Array>();
  const has = (bits: Uint32Array, i: number): boolean => (bits[i >> 5]! & (1 << (i & 31))) !== 0;
  const full = new Uint32Array((n >> 5) + 1);
  for (let i = 0; i <= n; i++) full[i >> 5]! |= 1 << (i & 31);
  const isFull = (bits: Uint32Array): boolean => bits.every((w, i) => w === full[i]);

  const byLevel: CommitNode[][] = [];
  /** Commits to come that not everything reaches. */
  let open = 0;
  const reach = (oid: Oid, bits: Uint32Array, known: boolean): void => {
    const had = reached.get(oid);
    if (had === bits) return;
    if (!had) {
      const node = repo.node(oid);
      (byLevel[levels.of(node)] ??= []).push(node);
      reached.set(oid, bits);
      if (!known) open++;
      return;
    }
    if (had.every((w, i) => (w | bits[i]!) === w)) return;
    const both = had.map((w, i) => w | bits[i]!);
    reached.set(oid, both);
    if (isFull(both)) open--;
  };
  const bit = (i: number): Uint32Array => {
    const bits = new Uint32Array(full.length);
    bits[i >> 5] = 1 << (i & 31);
    return bits;
  };
  reach(base, bit(n), n === 0);
  list.forEach(([oid], i) => reach(oid, bit(i), false));

  let run: Uint32Array = full;
  let length = 0;
  const count = (): void => {
    const based = has(run, n);
    for (let i = 0; i < n; i++) if (has(run, i) !== based) list[i]![1][based ? "behind" : "ahead"] += length;
  };
  for (let level = byLevel.length - 1; open > 0 && level > 0; level--) {
    for (const c of byLevel[level] ?? []) {
      const bits = reached.get(c.oid)!;
      const known = isFull(bits);
      if (!known) open--;
      if (bits === run) length++;
      else {
        count();
        run = bits;
        length = 1;
      }
      for (const p of c.parents) reach(p, bits, known);
    }
  }
  count();
  return result;
}

export interface WalkOptions {
  include: readonly Oid[];
  exclude?: readonly Oid[];
  firstParent?: boolean;
  /** Children before parents always; otherwise newest first as far as the walk can tell. */
  topo?: boolean;
  /** Do not go to commits this says no to; they need not exist. */
  want?: (oid: Oid) => boolean;
}

/**
 * Commits reachable from `include` and not from `exclude`. For everything users
 * can configure (paths, dates, simplification), see rev-list.
 */
export function* walkCommits(repo: Repository, o: WalkOptions): Generator<CommitNode> {
  const list = o.exclude?.length || o.topo ? limited(repo, o) : null;
  if (list && !o.topo) {
    yield* list;
    return;
  }
  if (list) {
    yield* topoSort(list, !!o.firstParent);
    return;
  }
  const seen = new Set<Oid>();
  const q = new CommitQueue();
  const add = (oid: Oid, child?: Oid): void => {
    if (seen.has(oid)) return;
    seen.add(oid);
    if (o.want && !o.want(oid)) return;
    q.push(repo.node(oid, child));
  };
  for (const i of o.include) add(i);
  for (let c = q.pop(); c; c = q.pop()) {
    yield c;
    for (const p of o.firstParent ? c.parents.slice(0, 1) : c.parents) add(p, c.oid);
  }
}

function limited(repo: Repository, o: WalkOptions): CommitNode[] {
  const HIDE = 1;
  const flags = new Map<Oid, number>();
  const q = new CommitQueue();
  let wanted = 0;
  const waiting = new Set<Oid>();
  const add = (oid: Oid, hide: boolean, child?: Oid): void => {
    const had = flags.get(oid);
    if (had === undefined && o.want && !o.want(oid)) return;
    if (had === undefined) {
      flags.set(oid, hide ? HIDE : 0);
      // What is hidden may be missing.
      const n = hide ? repo.tryNode(oid) : repo.node(oid, child);
      if (!n) return;
      q.push(n);
      waiting.add(oid);
      if (!hide) wanted++;
    } else if (hide && !had) {
      // Hide it and whatever of its history was already seen.
      const todo = [oid];
      while (todo.length) {
        const x = todo.pop()!;
        if (flags.get(x) !== 0) continue;
        flags.set(x, HIDE);
        if (waiting.has(x)) wanted--;
        else todo.push(...repo.node(x).parents);
      }
    }
  };
  for (const e of o.exclude ?? []) add(e, true);
  for (const i of o.include) add(i, false);
  const out: CommitNode[] = [];
  let slop = 5;
  let oldest = Infinity;
  while (q.size) {
    if (wanted === 0) {
      // Skewed clocks: look a little further while hidden commits are still as new as shown ones.
      if (q.peek()!.date >= oldest) slop = 5;
      else if (slop-- <= 0) break;
    } else slop = 5;
    const c = q.pop()!;
    waiting.delete(c.oid);
    const hide = flags.get(c.oid) === HIDE;
    if (!hide) {
      wanted--;
      out.push(c);
      oldest = Math.min(oldest, c.date);
    }
    for (const p of !hide && o.firstParent ? c.parents.slice(0, 1) : c.parents) add(p, hide, c.oid);
  }
  return out.filter((c) => flags.get(c.oid) === 0);
}

/** Children before parents, with lines of history kept together. */
export function topoSort<T extends CommitNode>(list: readonly T[], firstParent = false, byDate = false): T[] {
  const byOid = new Map(list.map((c) => [c.oid, c]));
  const degree = new Map<Oid, number>(list.map((c) => [c.oid, 0]));
  const parents = (c: T): readonly Oid[] => (firstParent ? c.parents.slice(0, 1) : c.parents);
  for (const c of list) for (const p of parents(c)) if (degree.has(p)) degree.set(p, degree.get(p)! + 1);
  const stack = list.filter((c) => degree.get(c.oid) === 0).reverse();
  const out: T[] = [];
  const ready = byDate ? new CommitQueue() : null;
  if (ready) while (stack.length) ready.push(stack.pop()!);
  for (;;) {
    const c = ready ? (ready.pop() as T | null) : stack.pop();
    if (!c) break;
    out.push(c);
    for (const p of parents(c)) {
      const d = degree.get(p);
      if (d === undefined) continue;
      degree.set(p, d - 1);
      if (d === 1) (ready ?? stack).push(byOid.get(p)!);
    }
  }
  return out;
}
