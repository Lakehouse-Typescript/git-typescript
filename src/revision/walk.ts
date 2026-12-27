import type { Oid } from "../objects/hash.js";
import type { CommitNode, Repository } from "../repository.js";
import { splitIdent } from "../ident.js";
import type { BStr } from "../util/bytes.js";
import { fatal, GitError } from "../util/errors.js";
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
/** A merge that differs from its first parent. */
const SIDE = 8192;
/** The other side has an equivalent change. */
const TWIN = 64;
const SHOWN = 128;
/** A child was shown, so this can border on the output. */
const CHILD_SHOWN = 256;
const DROPPED = 512;
/** Was put in the queue at some point. */
const SEEN = 1024;
/** Parent of a commit that is not excluded. */
const REACHED = 2048;
/** Leads to what --ancestry-path names. */
const UP = 4096;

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

/** What a graph has to know about a commit. */
export interface GraphLinks {
  /** Parents that get a line. */
  readonly edges: readonly Oid[];
  /** None of the parents is listed, not even one that gets no line because of --first-parent. */
  readonly root: boolean;
}

export interface WalkHooks {
  /** Compare the tree of a commit with that of a parent, or with nothing. */
  compare(c: CommitNode, parent: CommitNode | null): TreeChange;
  /** Text and other limits that need the commit itself. */
  accept(c: CommitNode, reflog: ReflogStep | null): boolean;
  /** Commits on one side of a symmetric difference that are repeated on the other. */
  twins?(left: readonly CommitNode[], right: readonly CommitNode[]): Set<Oid>;
  /** True for commits to pass over with all they lead to, because they are missing or somebody else's. */
  absent?(oid: Oid): boolean;
  /** Another way than paths to say which commits matter: parents to go on with and whether there is something to show. Children come before their parents. */
  trace?(c: CommitNode): { parents: readonly Oid[]; touched: boolean };
  /** Told all commits of a range before any is shown; returns those to go on with. */
  collected?(list: Entry[]): Entry[];
  /** Whether whoever shows the commits has all it wants, so that only the border is left. */
  enough?(): boolean;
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
  /** Each reflog occurrence has its own selector, even when several entries point at one commit. */
  declare reflog?: ReflogStep;
  flags = 0;
  /** After simplification. */
  parents: readonly Oid[];
  /** Per parent, whether nothing changed; filled for merges only. */
  same: boolean[] | null = null;
  source: BStr | null = null;
  /** Known only as a parent; the walk had no reason to read it. */
  unread = false;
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
  /** No change in the paths of interest. */
  get unchanged(): boolean {
    return this.has(SAME);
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
  /** Commits off the way of the walk are looked at too when a parent is rewritten. */
  private anywhere = false;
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
  /** A parent, or an error that names the commit it was needed for. */
  private parent(oid: Oid, child: Entry, comparing: boolean): Entry {
    const known = this.entries.get(oid);
    if (known) return known;
    let node: CommitNode | null = null;
    let why = `Could not read ${oid}`;
    try {
      node = this.repo.tryNode(oid);
    } catch (e) {
      if (!(e instanceof GitError) || e.code !== "OBJECT_TYPE_MISMATCH") throw e;
      why = `Object ${oid} not a commit`;
    }
    if (!node) {
      const c = child.node.oid;
      this.repo.ctx.error(why);
      throw fatal(comparing ? `cannot simplify commit ${c} (because of ${oid})` : this.s.limited ? "revision walk setup failed" : `Failed to traverse parents of commit ${c}`, "OBJECT_NOT_FOUND");
    }
    const e = this.make(node);
    this.entries.set(oid, e);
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
    e.unread = false;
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
    return e ? (e.flags & (HIDDEN | BOTTOM)) !== HIDDEN : !this.doomed.has(oid);
  }

  /** Look at the parents of a commit: queue them, unless the paths show that they do not matter. */
  private expand(e: Entry): void {
    if (e.has(EXPANDED)) return;
    e.flags |= EXPANDED;
    if (e.hidden) {
      for (const p of this.hiddenParents(e)) {
        this.hide(p);
        let known = this.entries.get(p);
        if (!known) {
          const node = this.repo.tryNode(p);
          // The history behind excluded commits may be missing.
          if (!node) continue;
          this.entries.set(p, (known = this.make(node)));
        }
        // One that waits already, found from another side, may have been read before it was hidden.
        this.hiddenParents(known).forEach((x) => this.hide(x));
        if (!known.has(SEEN)) this.enqueue(known);
      }
      return;
    }
    if (this.s.prune) this.simplify(e);
    const { parents } = e;
    for (let i = 0; i < parents.length && (i === 0 || !this.s.firstParent); i++) {
      if (this.hooks.absent?.(parents[i]!)) continue;
      const p = this.parent(parents[i]!, e, false);
      p.flags |= e.flags & (LEFT | UP);
      p.source ??= e.source;
      p.flags |= REACHED;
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
      if (i > 0 && s.firstParent) break;
      const p = this.parent(parents[i]!, e, true);
      const how = hooks.compare(e.node, p.node);
      if (how === "same") {
        same[i] = true;
        // An excluded side that brought everything must not hide the other sides.
        if (!s.simplifyHistory || !this.relevant(p.node.oid)) continue;
        if (i > 0) e.flags |= PULLED;
        e.parents = [p.node.oid];
        e.flags |= SAME;
        return;
      }
      if (i === 0 && parents.length > 1) e.flags |= SIDE;
      if (how === "added" && s.removeEmpty && hooks.compare(p.node, null) === "same") this.entry(p.node.oid).parents = [];
    }
    if (parents.length > 1) e.same = same;
    if (this.sameOverall(e, same)) e.flags |= SAME;
  }

  /** A merge changed nothing when it equals all parents that matter; excluded ones do if there are no others. */
  private sameOverall(e: Entry, same: readonly boolean[]): boolean {
    const matters = e.parents.map((p) => this.relevant(p));
    const any = matters.includes(true);
    const n = this.s.firstParent ? 1 : matters.length;
    for (let i = 0; i < n; i++) if (!same[i] && matters[i] === any) return false;
    return true;
  }

  start(list: readonly Start[]): void {
    for (const t of list) {
      if (this.hooks.absent?.(t.oid)) continue;
      const e = this.entry(t.oid);
      if (t.left) e.flags |= LEFT;
      e.source ??= t.name;
      if (t.bottom) e.flags |= BOTTOM;
      if (t.hidden) {
        this.hide(t.oid);
        // It may have been hidden as a parent before anyone read it.
        this.hiddenParents(e).forEach((x) => this.hide(x));
      }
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

  /** The commits of a range as they were found, with those that turned out to be excluded. */
  found: readonly Entry[] = [];

  /** All commits of the range, once it is certain that nothing excluded is among them. */
  private limit(): Entry[] {
    const { s } = this;
    for (const x of s.ancestryPath ?? []) this.entry(x).flags |= UP;
    let list: Entry[] = [];
    let last = Infinity;
    let patience = PATIENCE;
    for (let e = this.pop(); e; e = this.pop()) {
      if (s.since !== null && e.node.date < s.since) e.flags |= HIDDEN;
      this.expand(e);
      if (!e.hidden) {
        // Those that are not shown still count for what they pass on.
        const passed = (s.until !== null && e.node.date > s.until) || (s.sinceAsFilter !== null && e.node.date < s.sinceAsFilter);
        if (passed && !this.hooks.trace) continue;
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
    // Also those that turned out to be excluded, or go for other reasons, count as children.
    if (this.children) this.collectChildren(s.sort === "none" ? list : this.sorted(list));
    this.found = list;
    list = list.filter((e) => !e.hidden);
    // What was excluded later may decide whether a merge changed something.
    if (s.prune && !s.firstParent) this.refreshMerges(list);
    list = this.withoutTwins(list);
    if (s.ancestryPath) {
      list = this.onPath(list);
      if (s.prune && !s.firstParent) this.refreshMerges(list);
    }
    return s.leftOnly || s.rightOnly ? list.filter((e) => e.left === s.leftOnly) : list;
  }
  private refreshMerges(list: readonly Entry[]): void {
    for (const e of list) if (!e.has(SAME) && e.same && e.parents.length > 1) this.refreshSame(e, e.same);
  }
  private refreshSame(e: Entry, same: readonly boolean[]): void {
    if (this.sameOverall(e, same)) e.flags |= SAME;
    else e.flags &= ~SAME;
  }

  /** --cherry-pick and --cherry-mark. */
  private withoutTwins(list: Entry[]): Entry[] {
    const { twins } = this.hooks;
    if (!twins) return list;
    const single = list.filter((e) => e.node.parents.length <= 1);
    const left = single.filter((e) => e.left).map((e) => e.node);
    const right = single.filter((e) => !e.left).map((e) => e.node);
    if (left.length && right.length) for (const oid of twins(left, right)) this.entry(oid).flags |= TWIN;
    return this.s.dropTwins ? list.filter((e) => !e.twin) : list;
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
    return list.filter((e) => {
      if (down.has(e.node.oid) || e.has(UP)) return true;
      e.flags |= HIDDEN;
      return false;
    });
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
      return e.unread ? 0 : sort === "author-date" ? this.authorDate(e) : n.date;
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
      const old = e.parents;
      let parents: Oid[] = [];
      let same: boolean[] = [];
      old.forEach((p, i) => {
        const t = i > 0 && s.firstParent ? p : target(p);
        const was = e.same ? e.same[i]! : e.has(SAME);
        const at = parents.indexOf(t);
        if (at < 0) {
          parents.push(t);
          same.push(was);
        } else same[at] ||= was;
      });
      if (parents.length > 1 && !s.firstParent) {
        const drop = this.redundant(parents);
        // Keep something that explains where the content came from.
        if (same.some((x) => x) && parents.every((p, i) => !same[i] || drop.has(p))) {
          const keep = parents.findIndex((_, i) => same[i]);
          drop.delete(parents[keep]!);
        }
        same = same.filter((_, i) => !drop.has(parents[i]!));
        parents = parents.filter((p) => !drop.has(p));
      }
      e.parents = parents;
      e.same = same;
      if (parents.length !== old.length && !s.firstParent) {
        if (parents.length === 1 && !s.dense) e.flags &= ~SAME;
        else if (parents.length) {
          if (!e.has(SAME)) this.refreshSame(e, same);
        } else if (this.hooks.compare(e.node, null) === "same") e.flags |= SAME;
        else e.flags &= ~SAME;
      }
      const only = this.onlyRelevant(e);
      by.set(oid, !inList.has(oid) || only === null || !e.has(SAME) || (s.showPulls && e.has(SIDE)) ? oid : target(only));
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
    for (let i = 0; i < e.parents.length; i++) {
      const t = this.rewritten(e.parents[i]!, !this.s.limited, i > 0 && this.s.firstParent);
      if (t !== null && !out.includes(t)) out.push(t);
    }
    e.parents = out;
  }
  /** After the walk: the commit listed in place of one that the paths leave out. Null when nothing is left of its history. */
  standIn(oid: Oid): Oid | null {
    return this.rewritten(oid, false);
  }
  /** `ahead`: the walk may not have come here yet. `side`: it is not going to, because of --first-parent. */
  private rewritten(oid: Oid, ahead: boolean, side = false): Oid | null {
    for (;;) {
      const p = ahead ? this.entry(oid) : this.entries.get(oid);
      if (!p) return oid;
      if (ahead) {
        // With --first-parent some parents are not on the way. Being named here is all that happens to them, even if the walk gets there later.
        if (!p.has(SEEN) && (side || !this.anywhere)) {
          p.flags |= EXPANDED;
          p.unread = true;
          return oid;
        }
        this.expand(p);
      }
      if (p.hidden || !p.has(SAME) || (this.s.showPulls && !this.s.simplifyMerges && p.has(PULLED | SIDE))) return oid;
      if (!p.parents.length) return null;
      const next = this.onlyRelevant(p);
      if (next === null) return oid;
      oid = next;
    }
  }
  private onlyRelevant(e: Entry): Oid | null {
    if (!e.parents.length) return null;
    if (this.s.firstParent || e.parents.length === 1) return e.parents[0]!;
    const l = e.parents.filter((p) => this.relevant(p));
    return l.length === 1 ? l[0]! : null;
  }

  private wanted(e: Entry, reflog: ReflogStep | null = null): boolean {
    const { s } = this;
    if (e.has(HIDDEN | SHOWN | DROPPED) || (s.maximalOnly && e.has(REACHED))) return false;
    const date = reflog ? reflog.entry.time : e.node.date;
    if (s.until !== null && date > s.until) return false;
    if (s.sinceAsFilter !== null && date < s.sinceAsFilter) return false;
    const n = e.parents.length;
    if (n < s.minParents || (s.maxParents >= 0 && n > s.maxParents)) return false;
    if (!this.hooks.accept(e.node, reflog)) return false;
    if (s.prune && s.dense && e.has(SAME)) {
      if (s.showPulls && e.has(PULLED)) return true;
      if (!s.ancestry) return false;
      if (s.showPulls && e.has(SIDE)) return true;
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
      const { trace } = this.hooks;
      if (trace) list = this.trace(list, trace);
      if (s.simplifyMerges && s.prune) list = this.simplifyMerges(list);
      if (this.children && (trace || (s.simplifyMerges && s.prune))) this.collectChildren(list);
      source = this.hooks.collected?.(list) ?? list;
    } else source = this.stream();
    yield* this.output(source, s.ancestry && s.prune && s.dense);
  }

  private trace(list: readonly Entry[], visit: NonNullable<WalkHooks["trace"]>): Entry[] {
    for (const e of list) {
      const { parents, touched } = visit(e.node);
      e.parents = parents;
      if (!touched) e.flags |= SAME;
    }
    this.s.prune = this.s.dense = true;
    const kept = list.filter((e) => !e.has(SAME));
    if (this.s.ancestry) for (const e of kept) this.rewriteParents(e);
    return kept;
  }

  /** Just the commits given, without what they lead to. */
  *only(sorted: boolean): Generator<Step> {
    const { s } = this;
    const since = s.limited ? null : s.since;
    let list = this.starts.splice(0).filter((e) => since === null || e.node.date >= since);
    this.anywhere = true;
    if (sorted) list = list.sort((a, b) => b.node.date - a.node.date);
    if (this.hooks.trace) list = this.trace(list, this.hooks.trace);
    else if (s.prune && !s.limited) for (const e of list) this.simplify(e);
    const steps = this.output(list, !s.limited && s.ancestry && s.prune && s.dense);
    yield* s.reverse ? [...steps].reverse() : steps;
  }

  /** The commits a reflog leads through; repeated ones count each time. */
  *along(log: Iterable<ReflogStep>): Generator<Step> {
    const { s } = this;
    const entries = function* (w: HistoryWalk): Generator<Entry> {
      for (const step of log) {
        const oid = step.entry.new;
        if (!w.repo.knownNode(oid) && w.repo.odb.tryInfo(oid)?.type !== "commit") continue;
        const node = w.repo.node(oid);
        const e = new Entry(node);
        e.reflog = step;
        if (s.since !== null && step.entry.time < s.since) continue;
        if (s.prune) w.simplify(e);
        yield e;
      }
    };
    yield* this.output(entries(this), false);
  }

  private *output(source: Iterable<Entry>, rewrite: boolean): Generator<Step> {
    const { s } = this;
    const border: Entry[] = [];
    let left = s.maxCount;
    const last: Entry[] = [];
    let first = 0;
    if (left !== 0 && s.maxCountOldest !== 0) {
      for (const e of source) {
        if (!this.wanted(e, e.reflog)) continue;
        if (rewrite) this.rewriteParents(e);
        if (s.skip > 0) {
          s.skip--;
          continue;
        }
        if (s.maxCountOldest > 0) {
          // A commit is no border once it had its turn, unless another child comes later.
          e.flags &= ~CHILD_SHOWN;
          if (s.boundary) this.lookBehind(e, border);
          // Rotate the retained tail in place instead of shifting it for every commit.
          if (last.length < s.maxCountOldest) last.push(e);
          else {
            if (s.boundary) for (const p of last[first]!.parents) this.entry(p).flags &= ~CHILD_SHOWN;
            last[first] = e;
            first = (first + 1) % last.length;
          }
          continue;
        }
        if (s.boundary) this.lookBehind(e, border);
        e.flags |= SHOWN;
        if (e.reflog) this.mentioned(e.node.oid);
        yield { entry: e, boundary: false, reflog: e.reflog };
        // Children that come later do not look behind it any more.
        if (rewrite && !s.reverse) e.parents = [];
        if (--left === 0 || this.hooks.enough?.()) break;
      }
      for (let i = 0; i < last.length; i++) {
        const e = last[(first + i) % last.length]!;
        if (e.reflog) this.mentioned(e.node.oid);
        yield { entry: e, boundary: s.boundary && e.has(CHILD_SHOWN), reflog: e.reflog };
        // In case it is listed once more as a border.
        e.unread = true;
      }
    }
    if (!s.boundary) return;
    const edge = [...new Set(border)].filter((e) => e.has(CHILD_SHOWN) && !e.has(SHOWN | DROPPED)).reverse();
    // Commits the walk never came to are listed without parents.
    for (const e of edge) if (e.unread) e.parents = [];
    for (const e of this.sorted(edge)) yield { entry: e, boundary: true };
  }

  /** Take note that a commit was mentioned as an edge: it does not come again as boundary. */
  mentioned(oid: Oid): void {
    this.entry(oid).flags |= SHOWN;
  }

  /** The parents of a listed commit are the border, until they are listed themselves. */
  private lookBehind(e: Entry, border: Entry[]): void {
    for (const oid of e.parents) {
      const known = this.repo.knownNode(oid) !== null;
      const p = this.entry(oid);
      if (!known) p.unread = true;
      if (p.has(CHILD_SHOWN | SHOWN)) continue;
      p.flags |= CHILD_SHOWN;
      border.push(p);
    }
  }

  private collectChildren(list: readonly Entry[]): void {
    const kids = this.children!;
    kids.clear();
    for (const e of list) {
      for (const p of e.parents) {
        const l = kids.get(p);
        if (l) l.unshift(e.node.oid);
        else kids.set(p, [e.node.oid]);
      }
    }
  }

  /** Excluded commits that listed ones build on. */
  *borders(list: Iterable<Entry>): Generator<CommitNode> {
    const seen = new Set<Oid>();
    for (const e of list) {
      for (const p of e.parents) {
        const b = this.entries.get(p);
        if (!b?.hidden || seen.has(p)) continue;
        seen.add(p);
        yield b.node;
      }
    }
  }

  /** Commits taken for part of the range until something excluded led to them. */
  strays(): CommitNode[] {
    return this.found.filter((e) => e.hidden).map((e) => e.node);
  }

  /** The place of a commit in a graph. */
  links(e: Entry): GraphLinks {
    const { s } = this;
    const listed = (p: Oid): boolean => {
      const e = this.entry(p);
      return (s.boundary && e.has(CHILD_SHOWN)) || this.wanted(e);
    };
    const parents = e.parents.filter(listed);
    const first = e.parents[0];
    return { edges: s.firstParent ? parents.filter((p) => p === first) : parents, root: !parents.length };
  }

  /** Hide commits from the output without touching what is reachable from them. */
  drop(oid: Oid): void {
    this.entry(oid).flags |= DROPPED;
  }
}

/** Excluded commits to look at after the last interesting one. */
const PATIENCE = 5;
