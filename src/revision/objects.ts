import type { ObjectType, Oid } from "../objects/hash.js";
import type { CommitNode, Repository } from "../repository.js";
import { parseTag } from "../objects/commit.js";
import { EntrySet } from "../objects/entry-set.js";
import { eachTreeEntry, TOO_DEEP } from "../objects/tree.js";
import { bin, type BStr } from "../util/bytes.js";
import { fatal, GitError } from "../util/errors.js";
import { makeFilter, parseFilter, SETTLED, SHOW, SKIP, type Filter, type FilterSpec } from "./filter.js";
import { walkCommits } from "./graph.js";

export interface ListedObject {
  oid: Oid;
  type: ObjectType;
  /** Path it was found at, "" for commits, tags and root trees. */
  path: BStr;
}

export interface NamedObject {
  oid: Oid;
  /** Name shown with it, such as "v1.0" for a tag or "sub/file" for `HEAD:sub/file`. */
  name?: BStr;
  /** Its type, when the place it was found in says so. */
  type?: ObjectType;
}

export interface ObjectWalkOptions {
  /** A `--filter` specification. */
  filter?: BStr | FilterSpec | null;
  /** Filter objects named directly too. */
  filterProvided?: boolean;
  /** Note what the filter leaves out, in `omitted`. */
  collectOmitted?: boolean;
  /** Called for objects the repository does not have; true to go on without them. */
  missing?: (oid: Oid, type: ObjectType | null, path: BStr) => boolean;
  /** Do not look into, or list, objects this says no to. */
  want?: (oid: Oid) => boolean;
  /** Look only at entries of trees that this says yes to. */
  select?: (path: BStr, tree: boolean) => boolean;
  /** Blobs are taken on trust unless this asks for a check that they exist. */
  checkBlobs?: boolean;
  /** Get missing blobs from a promisor when they are checked. */
  fetch?: boolean;
  /** List only commits and tags. */
  commitsOnly?: boolean;
}

export interface ObjectListOptions extends ObjectWalkOptions {
  include: readonly (Oid | NamedObject)[];
  exclude?: readonly Oid[];
  /** Called with every excluded commit that borders on the listed ones. */
  edge?: (commit: Oid) => void;
  /** Count every excluded commit as an edge; history that is cut off hides some. */
  allEdges?: boolean;
  /** Pass over some commits and what only they hold, but go on to their parents. */
  skipCommit?: (commit: Oid) => boolean;
  /**
   * Look for what the excluded commits have only at paths that changed. Much faster
   * in big trees, but files that merely moved are listed again.
   */
  sparse?: boolean;
}

interface Item {
  oid: Oid;
  kind: "tree" | "blob";
  path: BStr;
  /** What it is an entry of. */
  tree: Oid;
}

/**
 * Finds the trees, blobs and tags that a set of commits needs. Commits come from
 * the caller, one by one or all at once; `objects` then yields what they hold and
 * no earlier commit held.
 */
export class ObjectWalk {
  /** What was hidden or listed. */
  readonly done = new Set<Oid>();
  private readonly hiddenTrees = new Set<Oid>();
  private readonly hiddenEntries: EntrySet;
  /** What was taken for a tree, and blobs that were named. No object can be something else later. */
  readonly trees = new Set<Oid>();
  private readonly blobs = new Set<Oid>();
  /** Entries of trees that were seen when they were done already. */
  private readonly settled: EntrySet;
  private readonly filter: Filter | null;
  private queue: { oid: Oid; type: ObjectType | null; name: BStr; given: boolean }[] = [];
  /** Root trees of walked commits, which count as found rather than named. */
  private readonly roots = new Set<Oid>();

  constructor(
    readonly repo: Repository,
    readonly o: ObjectWalkOptions = {},
  ) {
    this.settled = new EntrySet(repo.algo.rawsz);
    this.hiddenEntries = new EntrySet(repo.algo.rawsz);
    const f = typeof o.filter === "string" ? parseFilter(o.filter) : o.filter;
    this.filter = f ? makeFilter(repo, f) : null;
    if (this.filter && o.collectOmitted) this.filter.collect = true;
  }

  get omitted(): Set<Oid> {
    return this.filter?.omitted ?? new Set();
  }
  /** Whether an object was hidden or listed already. */
  knows(oid: Oid): boolean {
    return this.done.has(oid);
  }

  // ---- hiding

  hideOne(oid: Oid): void {
    this.done.add(oid);
  }

  /** Leave out an object and everything it leads to, except the history of commits. */
  hide(oid: Oid): void {
    const { odb } = this.repo;
    for (;;) {
      if (this.done.has(oid) && !this.isTree(oid)) return;
      const i = odb.tryInfo(oid);
      if (!i) return;
      this.done.add(oid);
      if (i.type === "tag") oid = parseTag(odb.read(oid, "tag").data, oid).object;
      else if (i.type === "commit") {
        const n = this.repo.tryNode(oid);
        if (n) this.hideTree(n.tree);
        return;
      } else {
        if (i.type === "tree") this.hideTree(oid);
        return;
      }
    }
  }
  private isTree(oid: Oid): boolean {
    return !this.hiddenTrees.has(oid) && this.repo.odb.tryInfo(oid)?.type === "tree";
  }

  hideTree(tree: Oid): void {
    if (this.o.commitsOnly) return;
    const todo = [tree];
    while (todo.length) {
      const oid = todo.pop()!;
      if (this.hiddenTrees.has(oid)) continue;
      this.hiddenTrees.add(oid);
      this.trees.add(oid);
      this.done.add(oid);
      // Whoever has the commit is taken to have its trees, even when we lack them.
      const o = this.repo.odb.tryRead(oid);
      if (!o || o.type !== "tree") continue;
      eachTreeEntry(o.data, this.repo.algo, (kind, child) => {
        if (kind === "tree") todo.push(child);
        else if (kind === "blob") this.done.add(child);
        return kind === "blob" || this.hiddenTrees.has(child);
      }, this.hiddenEntries);
    }
  }

  // ---- listing

  /** Queue an object named directly. */
  add(o: NamedObject, type: ObjectType | null = null): void {
    if (type === "tree") this.trees.add(o.oid);
    else if (type === "blob") this.blobs.add(o.oid);
    this.queue.push({ oid: o.oid, type, name: o.name ?? "", given: true });
  }

  /** Queue what a commit holds. Returns whether the commit itself passes the filter. */
  commit(c: { oid: Oid; tree: Oid }, given = false): boolean {
    if (!this.o.commitsOnly) {
      if (this.blobs.has(c.tree)) {
        const { ctx } = this.repo;
        ctx.error(`object ${c.tree} is a blob, not a tree`);
        ctx.error(`bad tree pointer ${c.tree} in commit ${c.oid}`);
        throw new GitError("OBJECT_TYPE_MISMATCH", `bad object ${c.oid}`);
      }
      this.roots.add(c.tree);
      this.queue.push({ oid: c.tree, type: "tree", name: "", given: false });
    }
    if (!this.filter || (given && !this.o.filterProvided)) return true;
    return (this.filter.plain("commit", c.oid) & SHOW) !== 0;
  }

  /** Everything queued so far that was not listed before. */
  *objects(): Generator<ListedObject> {
    const { odb } = this.repo;
    const list = this.queue;
    this.queue = [];
    for (const q of list) {
      if (this.done.has(q.oid)) continue;
      if (this.o.want && !this.o.want(q.oid)) continue;
      const type = q.type ?? odb.tryInfo(q.oid)?.type ?? null;
      if (type === null) {
        // It says itself what is wrong with an object that is there.
        if (odb.has(q.oid)) odb.tryRead(q.oid, true, true);
        this.lost(q.oid, null, q.name);
        continue;
      }
      const given = q.given && !this.o.filterProvided && !this.roots.has(q.oid);
      if (type === "tag") {
        this.done.add(q.oid);
        if (given || !this.filter || this.filter.plain("tag", q.oid) & SHOW) yield { oid: q.oid, type, path: q.name };
      } else if (this.o.commitsOnly) {
        this.done.add(q.oid);
      } else if (type === "tree") {
        if (this.filter) yield* this.filtered(q.oid, q.name, given);
        else yield* this.tree(q.oid, q.name);
      } else if (type === "blob") {
        const v = this.filter && !given ? this.filter.blob(q.oid, q.name) : SHOW | SETTLED;
        if (v & SETTLED) this.done.add(q.oid);
        if (v & SHOW) yield { oid: q.oid, type, path: q.name };
      }
    }
  }

  /** Looking at an object fetches it, if a promisor has it. */
  private has(oid: Oid): boolean {
    const { odb } = this.repo;
    return odb.has(oid) || (this.o.fetch === true && odb.tryInfo(oid) !== null);
  }
  private lost(oid: Oid, type: ObjectType | null, path: BStr): void {
    if (this.o.missing?.(oid, type, path)) {
      this.done.add(oid);
      return;
    }
    if (type === "tree") throw new GitError("OBJECT_NOT_FOUND", `bad tree object ${oid}`);
    throw new GitError("OBJECT_NOT_FOUND", type ? `missing ${type} object '${oid}'` : `unable to read ${oid}`);
  }

  private readTree(oid: Oid, path: BStr): Uint8Array | null {
    if (this.repo.tooDeep(path)) throw fatal(TOO_DEEP);
    const o = this.repo.odb.tryRead(oid);
    if (!o) {
      this.lost(oid, "tree", path);
      return null;
    }
    if (o.type !== "tree") {
      this.repo.ctx.error(`Object ${oid} not a tree`);
      throw new GitError("OBJECT_TYPE_MISMATCH", `bad tree object ${oid}`);
    }
    return o.data;
  }

  /** Whether an object is known to be something else than a tree has it. */
  private clashes(kind: "tree" | "blob", oid: Oid): boolean {
    const { trees } = this;
    if (this.done.has(oid)) return (kind === "tree") !== trees.has(oid);
    return kind === "tree" ? this.blobs.has(oid) : trees.has(oid);
  }
  private checkEntry(e: Item): void {
    const { oid, kind } = e;
    let is: ObjectType | undefined;
    if (this.clashes(kind, oid)) is = kind === "blob" ? "tree" : (this.repo.odb.tryInfo(oid)?.type ?? "blob");
    else if (this.repo.knownNode(oid)) is = "commit";
    if (is === undefined || is === kind) return;
    this.repo.ctx.error(`object ${oid} is a ${is}, not a ${kind}`);
    throw new GitError("OBJECT_TYPE_MISMATCH", `entry '${e.path.slice(e.path.lastIndexOf("/") + 1)}' in tree ${e.tree} has ${kind} mode, but is not a ${kind}`);
  }

  private *tree(root: Oid, name: BStr): Generator<ListedObject> {
    const { done, o } = this;
    // A stack of open trees keeps deep nesting off the call stack and generators flat.
    const stack: Item[] = [{ oid: root, kind: "tree", path: name, tree: "" }];
    const block: Item[] = [];
    while (stack.length) {
      const it = stack.pop()!;
      if (it.tree !== "") this.checkEntry(it);
      if (done.has(it.oid)) continue;
      if (o.want && !o.want(it.oid)) continue;
      if (it.kind === "blob") {
        done.add(it.oid);
        if (o.checkBlobs && !this.has(it.oid)) {
          this.lost(it.oid, "blob", it.path);
          continue;
        }
        yield { oid: it.oid, type: "blob", path: it.path };
        continue;
      }
      this.trees.add(it.oid);
      const data = this.readTree(it.oid, it.path);
      if (!data) continue;
      done.add(it.oid);
      yield { oid: it.oid, type: "tree", path: it.path };
      const lead = it.path === "" ? "" : it.path + "/";
      eachTreeEntry(data, this.repo.algo, (kind, oid, from, to) => {
        if (kind === "commit") return false;
        if (done.has(oid) && !this.clashes(kind, oid)) return true;
        const path = lead + bin(data, from, to);
        if (!o.select || o.select(path, kind === "tree")) block.push({ oid, kind, path, tree: it.oid });
        return false;
      }, this.settled);
      while (block.length) stack.push(block.pop()!);
    }
  }

  private *filtered(oid: Oid, path: BStr, given: boolean, shown: Set<Oid> = this.shownTrees): Generator<ListedObject> {
    const { done, o } = this;
    const filter = this.filter!;
    this.trees.add(oid);
    if (done.has(oid)) return;
    if (o.want && !o.want(oid)) return;
    const v = given ? SHOW : filter.enter(oid, path);
    if (v & SHOW && !shown.has(oid)) {
      const data = this.readTree(oid, path);
      if (!data) {
        if (!given) filter.leave();
        return;
      }
      shown.add(oid);
      yield { oid, type: "tree", path };
    }
    if (v & SETTLED) done.add(oid);
    if (v & SKIP) {
      this.repo.ctx.trace.log("", `Skipping contents of tree ${path === "" ? "" : path + "/"}...`);
    } else {
      const data = this.readTree(oid, path);
      const lead = path === "" ? "" : path + "/";
      const items: Item[] = [];
      if (data) {
        eachTreeEntry(data, this.repo.algo, (kind, child, from, to) => {
          if (kind === "commit") return;
          const path = lead + bin(data, from, to);
          if (!o.select || o.select(path, kind === "tree")) items.push({ kind, oid: child, path, tree: oid });
        });
      }
      for (const i of items) {
        this.checkEntry(i);
        if (i.kind === "tree") {
          yield* this.filtered(i.oid, i.path, false, shown);
          continue;
        }
        if (done.has(i.oid) || (o.want && !o.want(i.oid))) continue;
        const b = filter.blob(i.oid, i.path);
        if (b & SETTLED) done.add(i.oid);
        if (!(b & SHOW)) continue;
        done.add(i.oid);
        if (o.checkBlobs && !this.has(i.oid)) {
          this.lost(i.oid, "blob", i.path);
          continue;
        }
        yield { oid: i.oid, type: "blob", path: i.path };
      }
    }
    if (!given) filter.leave();
  }
  private readonly shownTrees = new Set<Oid>();
}

/** Follow tags to what they stand for; `tags` are the tag objects on the way. */
export function unwrapTags(repo: Repository, oid: Oid): { oid: Oid; type: ObjectType | null; tags: { oid: Oid; tag: BStr; object: Oid; type: ObjectType }[] } {
  const tags: { oid: Oid; tag: BStr; object: Oid; type: ObjectType }[] = [];
  for (;;) {
    const type = repo.odb.tryInfo(oid)?.type ?? null;
    if (type !== "tag") return { oid, type, tags };
    const t = parseTag(repo.odb.read(oid, "tag").data, oid);
    tags.push({ oid, tag: t.tag, object: t.object, type: t.type });
    oid = t.object;
  }
}

/** Objects reachable from `include` and not from `exclude`: commits first, then what they hold. */
export function* listObjects(repo: Repository, o: ObjectListOptions): Generator<ListedObject> {
  const walk = new ObjectWalk(repo, o);
  const commits: Oid[] = [];
  const named = new Set<Oid>();
  for (const x of o.include) {
    const from: NamedObject = typeof x === "string" ? { oid: x } : x;
    if (o.want && !o.want(from.oid)) continue;
    if (from.type === "tree") {
      walk.add(from, "tree");
      continue;
    }
    const end = unwrapTags(repo, from.oid);
    end.tags.forEach((t, i) => walk.add({ oid: t.oid, name: i === 0 && from.name ? from.name : t.tag }, "tag"));
    if (end.type === "commit") {
      commits.push(end.oid);
      named.add(end.oid);
    } else walk.add({ oid: end.oid, name: end.tags.length ? "" : from.name }, end.type);
  }
  const hidden: Oid[] = [];
  for (const x of o.exclude ?? []) {
    const end = unwrapTags(repo, x);
    for (const t of end.tags) walk.hideOne(t.oid);
    if (end.type === "commit") hidden.push(end.oid);
    else if (end.type !== null) walk.hide(end.oid);
  }
  const list: CommitNode[] = [];
  for (const c of commits.length ? walkCommits(repo, { include: commits, exclude: hidden, want: o.want }) : []) list.push(c);
  if (hidden.length) hideEdges(repo, walk, list, o.edge, o.sparse, o.allEdges ? hidden : []);
  for (const c of list) {
    if (o.skipCommit?.(c.oid)) continue;
    if (walk.commit(c, named.has(c.oid))) yield { oid: c.oid, type: "commit", path: "" };
  }
  yield* walk.objects();
}

/** Hide the trees of the excluded commits that listed ones build on, and of `more`. */
export function hideEdges(repo: Repository, walk: ObjectWalk, list: readonly CommitNode[], edge?: (commit: Oid) => void, sparse = false, more: readonly Oid[] = []): void {
  const trees: Oid[] = [];
  const inside = new Set(list.map((c) => c.oid));
  const seen = new Set<Oid>();
  for (const parents of [...list.map((c) => c.parents), more]) {
    for (const p of parents) {
      if (inside.has(p) || seen.has(p)) continue;
      seen.add(p);
      const n = repo.tryNode(p);
      if (!n) continue;
      if (sparse) trees.push(n.tree);
      else walk.hideTree(n.tree);
      edge?.(p);
    }
  }
  if (trees.length) hideChanged(repo, trees, list.map((c) => c.tree), walk.done, walk.trees);
}

/** Mark what the `hidden` trees hold as done, but only at the paths where `wanted` trees have something else. */
export function hideChanged(repo: Repository, hidden: Iterable<Oid>, wanted: Iterable<Oid>, done: Set<Oid>, trees: Set<Oid> = done): void {
  const todo: { hidden: Set<Oid>; wanted: Set<Oid> }[] = [{ hidden: new Set(hidden), wanted: new Set(wanted) }];
  while (todo.length) {
    const at = todo.pop()!;
    for (const t of at.hidden) {
      done.add(t);
      trees.add(t);
    }
    if (at.hidden.size === 0 || [...at.wanted].every((t) => done.has(t))) continue;
    const below = new Map<BStr, { hidden: Set<Oid>; wanted: Set<Oid> }>();
    const look = (tree: Oid, side: "hidden" | "wanted"): void => {
      const o = repo.odb.tryRead(tree);
      if (o?.type !== "tree") return;
      eachTreeEntry(o.data, repo.algo, (kind, child, from, to) => {
        if (kind === "blob" && side === "hidden") done.add(child);
        if (kind !== "tree") return;
        const name = bin(o.data, from, to);
        let b = below.get(name);
        if (!b) below.set(name, (b = { hidden: new Set(), wanted: new Set() }));
        b[side].add(child);
      });
    };
    for (const t of at.hidden) look(t, "hidden");
    for (const t of at.wanted) if (!at.hidden.has(t)) look(t, "wanted");
    todo.push(...below.values());
  }
}
