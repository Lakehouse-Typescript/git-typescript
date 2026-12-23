import type { Oid } from "../objects/hash.js";
import type { CommitNode, Repository } from "../repository.js";
import { splitIdent } from "../ident.js";
import type { BStr } from "../util/bytes.js";
import { CommitQueue } from "./graph.js";
import type { ReflogStep } from "./reflog-walk.js";
import type { TreeChange } from "./tree-same.js";

/** The machinery behind history commands: which commits a set of limits selects, and in which order. */

const HIDDEN = 1;
/** Parents have been looked at. */
const EXPANDED = 2;
/** Named as excluded by the user, as opposed to reached from there. */
const BOTTOM = 4;
const LEFT = 8;
/** No change in the paths of interest. */
const SAME = 16;
/** A merge that took its content from a parent other than the first. */
const PULLED = 32;
/** The other side has an equivalent change. */
const TWIN = 64;
const SHOWN = 128;
/** A child was shown, so this can border on the output. */
const CHILD_SHOWN = 256;
const DROPPED = 512;
/** Was put in the queue at some point. */
const SEEN = 1024;

export type SortOrder = "none" | "topo" | "date" | "author-date";

export interface WalkSettings {
  sort: SortOrder;
  firstParent: boolean;
  excludeFirstParentOnly: boolean;
  /** Collect everything before showing anything. */
  limited: boolean;
  /** Paths were given: compare trees. */
  prune: boolean;
  dense: boolean;
  /** Follow only the parent a merge took everything from. */
  simplifyHistory: boolean;
  simplifyMerges: boolean;
  removeEmpty: boolean;
  showPulls: boolean;
  /** Parents are of interest, so rewrite them to listed commits. */
  ancestry: boolean;
  /** Null: off; otherwise the commits given, or none for the excluded ones. */
  ancestryPath: readonly Oid[] | null;
  boundary: boolean;
  maximalOnly: boolean;
  leftOnly: boolean;
  rightOnly: boolean;
  /** Leave out commits that have an equivalent on the other side. */
  dropTwins?: boolean;
  /** Newest and oldest dates to show; null for no limit. */
  until: number | null;
  since: number | null;
  sinceAsFilter: number | null;
  minParents: number;
  maxParents: number;
  skip: number;
  maxCount: number;
  maxCountOldest: number;
  reverse: boolean;
}

export interface WalkHooks {
  /** Compare the tree of a commit with that of a parent, or with nothing. */
  compare(c: CommitNode, parent: CommitNode | null): TreeChange;
  /** Text and other limits that need the commit itself. */
  accept(c: CommitNode, reflog: ReflogStep | null): boolean;
  /** Commits on one side of a symmetric difference that are repeated on the other. */
  twins?(left: readonly CommitNode[], right: readonly CommitNode[]): Set<Oid>;
}

export interface Start {
  oid: Oid;
  hidden: boolean;
  left: boolean;
  bottom: boolean;
  /** Argument it comes from. */
  name: BStr;
}

export class Entry {
  flags = 0;
  /** After simplification. */
  parents: readonly Oid[];
  /** Per parent, whether nothing changed; filled for merges only. */
  same: boolean[] | null = null;
  source: BStr | null = null;
  constructor(readonly node: CommitNode) {
    this.parents = node.parents;
  }
  has(f: number): boolean {
    return (this.flags & f) !== 0;
  }
  get hidden(): boolean {
    return this.has(HIDDEN);
  }
  get left(): boolean {
    return this.has(LEFT);
  }
  get twin(): boolean {
    return this.has(TWIN);
  }
}

export interface Step {
  entry: Entry;
  boundary: boolean;
  reflog?: ReflogStep | null;
}

export class HistoryWalk {
  private readonly entries = new Map<Oid, Entry>();
  private readonly queue = new CommitQueue();
  private readonly waiting = new Set<Oid>();
  /** Hidden commits nobody has looked at yet. */
  private readonly doomed = new Set<Oid>();
  /** Queued commits that may still be shown. */
  private open = 0;
  private readonly starts: Entry[] = [];
  /** For --simplify-merges: what each commit is replaced by. */
  private readonly authorDates = new Map<Oid, number>();
  children: Map<Oid, Oid[]> | null = null;

  constructor(
    readonly repo: Repository,
    readonly s: WalkSettings,
    private readonly hooks: WalkHooks,
  ) {}

  entry(oid: Oid): Entry {
    let e = this.entries.get(oid);
    if (!e) this.entries.set(oid, (e = this.make(this.repo.node(oid))));
    return e;
  }
  private make(node: CommitNode): Entry {
    const e = new Entry(node);
    if (this.doomed.delete(node.oid)) e.flags = HIDDEN;
    return e;
  }

  // ---- finding commits

  private enqueue(e: Entry): void {
    e.flags |= SEEN;
    this.queue.push(e.node);
    this.waiting.add(e.node.oid);
    if (!e.hidden) this.open++;
  }

  private hide(oid: Oid): void {
    const todo = [oid];
    while (todo.length) {
      const x = todo.pop()!;
      let e = this.entries.get(x);
      if (!e) {
        this.doomed.add(x);
        // What is known already costs nothing to follow.
        const node = this.repo.knownNode(x);
        if (!node) continue;
        this.entries.set(x, (e = new Entry(node)));
        this.doomed.delete(x);
      }
      if (e.hidden) continue;
      e.flags |= HIDDEN;
      if (this.waiting.has(x)) this.open--;
      todo.push(...this.hiddenParents(e));
    }
  }
  private hiddenParents(e: Entry): readonly Oid[] {
    return this.s.excludeFirstParentOnly ? e.node.parents.slice(0, 1) : e.node.parents;
  }

  private relevant(oid: Oid): boolean {
    const e = this.entries.get(oid);
    return !e || (e.flags & (HIDDEN | BOTTOM)) !== HIDDEN;
  }

  /** Look at the parents of a commit: queue them, unless the paths show that they do not matter. */
  private expand(e: Entry): void {
    if (e.has(EXPANDED)) return;
    e.flags |= EXPANDED;
    if (e.hidden) {
      for (const p of this.hiddenParents(e)) {
        this.hide(p);
        let known = this.entries.get(p);
        if (known?.has(SEEN)) continue;
        if (!known) {
          const node = this.repo.tryNode(p);
          // The history behind excluded commits may be missing.
          if (!node) continue;
          this.entries.set(p, (known = this.make(node)));
          this.hiddenParents(known).forEach((x) => this.hide(x));
        }
        this.enqueue(known);
      }
      return;
    }
    if (this.s.prune) this.simplify(e);
    const { parents } = e;
    for (let i = 0; i < parents.length && (i === 0 || !this.s.firstParent); i++) {
      const p = this.entry(parents[i]!);
      p.flags |= e.flags & LEFT;
      p.source ??= e.source;
      if (!p.has(SEEN)) this.enqueue(p);
    }
  }

  private simplify(e: Entry): void {
    const { s, hooks } = this;
    const { parents } = e;
    if (!parents.length) {
      if (hooks.compare(e.node, null) === "same") e.flags |= SAME;
      return;
    }
    if (!s.dense && parents.length === 1) return;
    const same: boolean[] = parents.map(() => false);
    for (let i = 0; i < parents.length; i++) {
      // Later parents only lead away from the first-parent chain.
      if (i > 0 && s.firstParent) break;
      const p = this.entry(parents[i]!);
      const how = hooks.compare(e.node, p.node);
      if (how === "same") {
        same[i] = true;
        if (i > 0 && s.showPulls) e.flags |= PULLED;
        // An excluded side that brought everything must not hide the other sides.
        if (!s.simplifyHistory || !this.relevant(p.node.oid)) continue;
        e.parents = [p.node.oid];
        e.flags |= SAME;
        return;
      }
      if (how === "added" && s.removeEmpty && hooks.compare(p.node, null) === "same") this.entry(p.node.oid).parents = [];
    }
    if (parents.length > 1) e.same = same;
    if (this.sameOverall(e, same)) e.flags |= SAME;
  }

  /** A merge changed nothing when it equals all parents that matter. */
  private sameOverall(e: Entry, same: readonly boolean[]): boolean {
    const n = this.s.firstParent ? Math.min(1, e.parents.length) : e.parents.length;
    let relevant = 0;
    let changedRelevant = false;
    let changedOther = false;
    for (let i = 0; i < n; i++) {
      const matters = this.relevant(e.parents[i]!);
      if (matters) relevant++;
      if (same[i]) continue;
      if (matters) changedRelevant = true;
      else changedOther = true;
    }
    return relevant ? !changedRelevant : !changedOther;
  }

  start(list: readonly Start[]): void {
    for (const t of list) {
      const e = this.entry(t.oid);
      if (t.left) e.flags |= LEFT;
      e.source ??= t.name;
      if (t.bottom) e.flags |= BOTTOM;
      if (t.hidden) this.hide(t.oid);
      if (e.has(SEEN)) continue;
      this.starts.push(e);
      this.enqueue(e);
    }
  }

  private pop(): Entry | null {
    const n = this.queue.pop();
    if (!n) return null;
    this.waiting.delete(n.oid);
    const e = this.entries.get(n.oid)!;
    if (!e.hidden) this.open--;
    return e;
  }

  /** Commits as they come, for walks that exclude nothing. */
  private *stream(): Generator<Entry> {
    for (let e = this.pop(); e; e = this.pop()) {
      if (this.s.since !== null && e.node.date < this.s.since) continue;
      this.expand(e);
      yield e;
    }
  }

  /** All commits of the range, once it is certain that nothing excluded is among them. */
  private limit(): Entry[] {
    const { s } = this;
    let list: Entry[] = [];
    let last = Infinity;
    let patience = PATIENCE;
    for (let e = this.pop(); e; e = this.pop()) {
      if (s.since !== null && e.node.date < s.since) e.flags |= HIDDEN;
      this.expand(e);
      if (!e.hidden) {
        if (s.until !== null && e.node.date > s.until) continue;
        if (s.sinceAsFilter !== null && e.node.date < s.sinceAsFilter) continue;
        list.push(e);
        last = e.node.date;
        continue;
      }
      // With skewed clocks an excluded commit can still lead to one that is in the list.
      const next = this.queue.peek();
      if (!next) break;
      if (this.open > 0 || next.date >= last) patience = PATIENCE;
      else if (--patience <= 0) break;
    }
    list = list.filter((e) => !e.hidden);
    // What was excluded later may decide whether a merge changed something.
    if (s.prune) for (const e of list) if (e.same && e.parents.length > 1) this.refreshSame(e, e.same);
    list = this.sides(list);
    if (s.ancestryPath) list = this.onPath(list);
    if (s.maximalOnly) list = this.maximal(list);
    return list;
  }
  private refreshSame(e: Entry, same: readonly boolean[]): void {
    if (this.sameOverall(e, same)) e.flags |= SAME;
    else e.flags &= ~SAME;
  }

  /** --cherry-pick and the like, --left-only, --right-only. */
  private sides(list: Entry[]): Entry[] {
    const { s, hooks } = this;
    if (hooks.twins) {
      const single = list.filter((e) => e.node.parents.length <= 1);
      const left = single.filter((e) => e.left).map((e) => e.node);
      const right = single.filter((e) => !e.left).map((e) => e.node);
      if (left.length && right.length) for (const oid of hooks.twins(left, right)) this.entry(oid).flags |= TWIN;
    }
    if (s.dropTwins) list = list.filter((e) => !e.twin);
    if (!s.leftOnly && !s.rightOnly) return list;
    return list.filter((e) => e.left === s.leftOnly);
  }

  /** Commits that are ancestors or descendants of the given ones; the rest counts as excluded. */
  private onPath(list: Entry[]): Entry[] {
    const given = this.s.ancestryPath!;
    const roots = given.length ? given : this.starts.filter((e) => e.has(BOTTOM)).map((e) => e.node.oid);
    const down = new Set<Oid>(roots);
    // Children come before parents most of the time; repeat for the exceptions.
    for (let more = true; more; ) {
      more = false;
      for (let i = list.length - 1; i >= 0; i--) {
        const e = list[i]!;
        if (down.has(e.node.oid) || !e.parents.some((p) => down.has(p))) continue;
        down.add(e.node.oid);
        more = true;
      }
    }
    const up = new Set<Oid>(given);
    const todo = [...given];
    while (todo.length) {
      const e = this.entries.get(todo.pop()!);
      for (const p of e?.parents ?? []) {
        if (up.has(p)) continue;
        up.add(p);
        todo.push(p);
      }
    }
    return list.filter((e) => {
      if (down.has(e.node.oid) || up.has(e.node.oid)) return true;
      e.flags |= HIDDEN;
      return false;
    });
  }

  private maximal(list: Entry[]): Entry[] {
    const reached = new Set<Oid>();
    for (const e of list) for (const p of e.node.parents) reached.add(p);
    return list.filter((e) => !reached.has(e.node.oid));
  }

  // ---- ordering

  private authorDate(e: Entry): number {
    const { oid } = e.node;
    let d = this.authorDates.get(oid);
    if (d === undefined) this.authorDates.set(oid, (d = splitIdent(this.repo.commit(oid).author)?.date?.time ?? 0));
    return d;
  }

  /** Children before parents. */
  sorted(list: readonly Entry[]): Entry[] {
    const { sort } = this.s;
    const waitingFor = new Map<Oid, number>();
    for (const e of list) waitingFor.set(e.node.oid, 0);
    for (const e of list) for (const p of e.parents) if (waitingFor.has(p)) waitingFor.set(p, waitingFor.get(p)! + 1);
    const tips = list.filter((e) => waitingFor.get(e.node.oid) === 0);
    const out: Entry[] = [];
    const done = (e: Entry, ready: (p: Entry) => void): void => {
      out.push(e);
      for (const p of e.parents) {
        const n = waitingFor.get(p);
        if (n === undefined) continue;
        waitingFor.set(p, n - 1);
        if (n === 1) ready(this.entries.get(p)!);
      }
    };
    if (sort === "topo" || sort === "none") {
      const stack = tips.reverse();
      for (let e = stack.pop(); e; e = stack.pop()) done(e, (p) => stack.push(p));
      return out;
    }
    // Commits the walk never came to count as very old.
    const date = (n: CommitNode): number => {
      const e = this.entries.get(n.oid)!;
      return !e.has(SEEN) ? 0 : sort === "author-date" ? this.authorDate(e) : n.date;
    };
    const q = new CommitQueue((x, y) => date(y) - date(x));
    for (const t of tips) q.push(t.node);
    for (let n = q.pop(); n; n = q.pop()) done(this.entries.get(n.oid)!, (p) => q.push(p.node));
    return out;
  }

  // ---- merges that explain nothing

  private simplifyMerges(list: Entry[]): Entry[] {
    const { s } = this;
    const by = new Map<Oid, Oid>();
    const inList = new Set(list.map((e) => e.node.oid));
    const order = this.sorted(list).reverse();
    const target = (oid: Oid): Oid => by.get(oid) ?? oid;
    for (const e of order) {
      const { oid } = e.node;
      const old = s.firstParent ? e.parents.slice(0, 1) : e.parents;
      let parents: Oid[] = [];
      let same: boolean[] = [];
      old.forEach((p, i) => {
        const t = target(p);
        const was = e.same ? e.same[i]! : e.has(SAME);
        const at = parents.indexOf(t);
        if (at < 0) {
          parents.push(t);
          same.push(was);
        } else same[at] ||= was;
      });
      if (parents.length > 1) {
        const drop = this.redundant(parents);
        // Keep something that explains where the content came from.
        if (same.some((x) => x) && parents.every((p, i) => !same[i] || drop.has(p))) {
          const keep = parents.findIndex((_, i) => same[i]);
          drop.delete(parents[keep]!);
        }
        same = same.filter((_, i) => !drop.has(parents[i]!));
        parents = parents.filter((p) => !drop.has(p));
        const changed = parents.length !== old.length;
        if (changed || e.same) {
          e.parents = parents;
          e.same = parents.length > 1 ? same : null;
          this.refreshSame(e, same);
        }
      }
      e.parents = parents;
      const relevant = parents.filter((p) => this.relevant(p));
      const stays = !parents.length || relevant.length > 1 || !e.has(SAME) || (s.showPulls && e.has(PULLED)) || relevant.length === 0;
      by.set(oid, stays || !inList.has(oid) ? oid : target(relevant[0]!));
    }
    return list.filter((e) => target(e.node.oid) === e.node.oid);
  }

  /** Parents that are ancestors of others, or empty roots. */
  private redundant(parents: readonly Oid[]): Set<Oid> {
    const drop = new Set<Oid>();
    for (const p of parents) {
      const e = this.entry(p);
      if (!e.parents.length && e.has(SAME) && !e.hidden) drop.add(p);
    }
    const rest = parents.filter((p) => !drop.has(p));
    for (const p of rest) {
      if (rest.some((o) => o !== p && !drop.has(o) && this.reaches(o, p))) drop.add(p);
    }
    return drop;
  }
  private reaches(from: Oid, to: Oid): boolean {
    const seen = new Set<Oid>([from]);
    const todo = [from];
    while (todo.length) {
      const x = todo.pop()!;
      if (x === to) return true;
      for (const p of this.entries.get(x)?.parents ?? this.repo.node(x).parents) {
        if (seen.has(p)) continue;
        seen.add(p);
        todo.push(p);
      }
    }
    return false;
  }

  // ---- output

  /** The nearest listed ancestor in place of each parent. */
  private rewriteParents(e: Entry): void {
    const out: Oid[] = [];
    const n = this.s.firstParent ? Math.min(1, e.parents.length) : e.parents.length;
    for (let i = 0; i < n; i++) {
      const t = this.rewritten(e.parents[i]!);
      if (t !== null && !out.includes(t)) out.push(t);
    }
    e.parents = out;
  }
  private rewritten(oid: Oid): Oid | null {
    for (;;) {
      const p = this.entry(oid);
      if (!this.s.limited) this.expandEarly(p);
      if (p.hidden || !p.has(SAME)) return oid;
      if (!p.parents.length) return null;
      const next = this.onlyRelevant(p);
      if (next === null) return oid;
      oid = next;
    }
  }
  private expandEarly(p: Entry): void {
    this.expand(p);
  }
  private onlyRelevant(e: Entry): Oid | null {
    const n = this.s.firstParent ? 1 : e.parents.length;
    if (n === 1 || e.parents.length === 1) return e.parents[0]!;
    const l = e.parents.filter((p) => this.relevant(p));
    return l.length === 1 ? l[0]! : null;
  }

  private wanted(e: Entry, reflog: ReflogStep | null = null): boolean {
    const { s } = this;
    if (e.has(HIDDEN | SHOWN | DROPPED)) return false;
    const date = reflog ? reflog.entry.time : e.node.date;
    if (s.until !== null && date > s.until) return false;
    if (s.sinceAsFilter !== null && date < s.sinceAsFilter) return false;
    const n = e.parents.length;
    if (n < s.minParents || (s.maxParents >= 0 && n > s.maxParents)) return false;
    if (!this.hooks.accept(e.node, reflog)) return false;
    if (s.prune && s.dense && e.has(SAME)) {
      if (s.showPulls && e.has(PULLED)) return true;
      if (!s.ancestry) return false;
      // Merges tie the picture together as long as two lines of it are listed.
      return e.parents.filter((p) => this.relevant(p)).length > 1;
    }
    return true;
  }

  *run(): Generator<Step> {
    const { s } = this;
    const steps = this.forward();
    if (!s.reverse) {
      yield* steps;
      return;
    }
    yield* [...steps].reverse();
  }

  private *forward(): Generator<Step> {
    const { s } = this;
    let source: Iterable<Entry>;
    if (s.limited) {
      let list = this.limit();
      if (s.sort !== "none") list = this.sorted(list);
      if (s.simplifyMerges) list = this.simplifyMerges(list);
      if (this.children) this.collectChildren(list);
      source = list;
    } else source = this.stream();
    yield* this.output(source, s.ancestry && s.prune && s.dense && !s.simplifyMerges);
  }

  /** Just the commits given, without what they lead to. */
  *only(sorted: boolean): Generator<Step> {
    let list = [...this.starts];
    if (sorted) list = list.sort((a, b) => b.node.date - a.node.date);
    const steps = this.output(list, false);
    yield* this.s.reverse ? [...steps].reverse() : steps;
  }

  /** The commits a reflog leads through; repeated ones count each time. */
  *along(log: Iterable<ReflogStep>): Generator<Step> {
    const { s } = this;
    let current: ReflogStep | null = null;
    const entries = function* (w: HistoryWalk): Generator<Entry> {
      for (const step of log) {
        const node = w.repo.tryNode(step.entry.new);
        if (!node) continue;
        current = step;
        const e = new Entry(node);
        if (s.since !== null && step.entry.time < s.since) continue;
        if (s.prune) w.simplify(e);
        yield e;
      }
    };
    for (const step of this.output(entries(this), false, () => current)) yield { ...step, reflog: current };
  }

  private *output(source: Iterable<Entry>, rewrite: boolean, reflog: (() => ReflogStep | null) | null = null): Generator<Step> {
    const { s } = this;
    const border: Entry[] = [];
    let skip = s.skip;
    let left = s.maxCount;
    const last: Entry[] = [];
    if (left !== 0 && s.maxCountOldest !== 0) {
      for (const e of source) {
        if (!this.wanted(e, reflog?.())) continue;
        if (rewrite) this.rewriteParents(e);
        if (skip > 0) {
          skip--;
          continue;
        }
        if (s.maxCountOldest > 0) {
          last.push(e);
          if (last.length > s.maxCountOldest) last.shift();
          continue;
        }
        yield this.show(e, border);
        if (--left === 0) break;
      }
      for (const e of last) yield this.show(e, border);
    }
    if (!s.boundary) return;
    const edge = border.filter((e) => !e.has(SHOWN)).reverse();
    // Commits the walk never came to are listed without parents.
    for (const e of edge) if (!e.has(SEEN)) e.parents = [];
    for (const e of this.sorted(edge)) yield { entry: e, boundary: true };
  }

  private show(e: Entry, border: Entry[]): Step {
    e.flags |= SHOWN;
    if (this.s.boundary) {
      for (const oid of e.parents) {
        const p = this.entry(oid);
        if (p.has(CHILD_SHOWN | SHOWN)) continue;
        p.flags |= CHILD_SHOWN;
        border.push(p);
      }
    }
    return { entry: e, boundary: false };
  }

  private collectChildren(list: readonly Entry[]): void {
    const kids = this.children!;
    for (const e of list) {
      for (const p of e.parents) {
        const l = kids.get(p);
        if (l) l.unshift(e.node.oid);
        else kids.set(p, [e.node.oid]);
      }
    }
  }

  /** Hide commits from the output without touching what is reachable from them. */
  drop(oid: Oid): void {
    this.entry(oid).flags |= DROPPED;
  }
}

/** Excluded commits to look at after the last interesting one. */
const PATIENCE = 5;
