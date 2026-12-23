import type { Context } from "../context.js";
import type { ObjectType, Oid } from "../objects/hash.js";
import { eachTreeEntry, TOO_DEEP } from "../objects/tree.js";
import type { Repository } from "../repository.js";
import { bin, type BStr } from "../util/bytes.js";
import { fatal, GitError } from "../util/errors.js";
import { SparsePatterns } from "../worktree/sparse.js";
import { sparsePatterns, type FilterSpec } from "./filter.js";
import { hideChanged, unwrapTags } from "./objects.js";
import type { RevisionQuery } from "./rev-list.js";

/** Objects of one type that are found at one path. Paths of directories end in "/". */
export interface PathBatch {
  readonly path: BStr;
  readonly type: ObjectType;
  readonly oids: Oid[];
}

export interface PathWalkOptions {
  /** What to hand out; trees are read in any case. */
  commits?: boolean;
  trees?: boolean;
  blobs?: boolean;
  tags?: boolean;
  /** Pass over paths where nothing is new. */
  prune?: boolean;
  /** Look at all excluded commits that were named, not only at those next to included ones. */
  aggressive?: boolean;
  /** Only files that these patterns want. */
  sparse?: SparsePatterns | null;
  /** Leave out directories too that the patterns do not want. */
  sparseTrees?: boolean;
  /** Only blobs smaller than this. */
  limit?: number | null;
  /** Types that are not wanted are left out even when they were named. */
  strict?: boolean;
}

/** Whether a filter is one that walks by path know; complains if not. */
export function canWalkPaths(ctx: Context, f: FilterSpec): boolean {
  const deep = (f.kind === "combine" ? f.parts : [f]).find((p) => p.kind === "tree" && p.depth > 0);
  if (deep?.kind !== "tree") return true;
  ctx.error(`tree:${deep.depth} filter not supported by the path-walk API`);
  return false;
}

/** Turn a filter into options of a walk. False, after a complaint, when that cannot be done. */
export function filterPaths(repo: Repository, f: FilterSpec, o: PathWalkOptions): boolean {
  switch (f.kind) {
    case "blob:none":
      o.blobs = false;
      return true;
    case "blob:limit":
      if (f.limit === 0) o.blobs = false;
      else o.limit = Math.min(o.limit ?? Infinity, f.limit);
      return true;
    case "tree":
      if (!canWalkPaths(repo.ctx, f)) return false;
      o.trees = o.blobs = false;
      return true;
    case "type":
      if (f.type !== "commit") o.commits = false;
      if (f.type !== "tree") o.trees = false;
      if (f.type !== "blob") o.blobs = false;
      if (f.type !== "tag") o.tags = false;
      o.strict = true;
      return true;
    case "sparse": {
      if (o.sparse) {
        repo.ctx.warning("sparse filter cannot be combined with existing sparse patterns");
        return false;
      }
      let patterns;
      try {
        patterns = sparsePatterns(repo, f.oid);
      } catch (e) {
        if (!(e instanceof GitError)) throw e;
        repo.ctx.error(e.message);
        return false;
      }
      o.sparse = new SparsePatterns(repo, patterns, true);
      o.sparseTrees = false;
      if (!o.sparse.cone) repo.ctx.warning("sparse filter is not cone-mode compatible");
      return o.sparse.cone;
    }
    case "combine": return f.parts.every((p) => filterPaths(repo, p, o));
    case "auto": return false;
  }
}

/** Walks through history path by path instead of commit by commit, so that the versions of a file come together. */
export class PathWalk {
  /** Objects known to be on the excluded side. */
  readonly hidden = new Set<Oid>();
  private readonly repo: Repository;
  private readonly seen = new Set<Oid>();
  /** Trees met only where the sparse patterns do not look; they may hold wanted files elsewhere. */
  private readonly outside = new Set<Oid>();
  private readonly batches = new Map<BStr, PathBatch>();
  private readonly queued = new Set<BStr>();
  /** Paths of blobs and trees to visit, the next one last. */
  private readonly blobs: BStr[] = [];
  private readonly trees: BStr[] = [];
  private paths = 0;
  /** Everything was visited in order; what is left follows. */
  private rest = false;
  /** A tree could not be read; the walk ended there. */
  failed = false;

  constructor(
    private readonly query: RevisionQuery,
    private readonly o: PathWalkOptions = {},
  ) {
    this.repo = query.repo;
  }

  *run(): Generator<PathBatch> {
    const { trace } = this.repo.ctx;
    trace.enter("path-walk", "commit-walk");
    const commits: PathBatch = { path: "", type: "commit", oids: [] };
    const roots = this.batch("", "tree");
    const tags = this.commits(commits, roots);
    trace.data("path-walk", "commits", commits.oids.length);
    trace.leave("path-walk", "commit-walk");
    if (this.o.commits !== false && commits.oids.length) yield commits;
    trace.enter("path-walk", "path-walk");
    for (const b of tags) if (b.oids.length) yield* this.visit(b);
    this.batches.delete("");
    yield* this.visit(roots);
    yield* this.drain();
    // Of what the index named, some paths may not have come up on the way.
    this.rest = true;
    for (const b of this.batches.values()) this.enqueue(b);
    yield* this.drain();
    trace.data("path-walk", "paths", this.paths);
    trace.leave("path-walk", "path-walk");
  }

  // ---- where to start

  /** Sort out what was named; returns the batches of tags and of blobs that have no path. */
  private named(): PathBatch[] {
    const tags: PathBatch = { path: "/tags", type: "tag", oids: [] };
    const blobs: PathBatch = { path: "/tagged-blobs", type: "blob", oids: [] };
    const { include, exclude } = this.query;
    const excluded = new Set<Oid>();
    for (const it of exclude) {
      const end = unwrapTags(this.repo, it.oid);
      for (const x of [end, ...end.tags]) excluded.add(x.oid);
      if (end.type === "tree") this.hideTree(end.oid);
    }
    for (const x of excluded) this.hidden.add(x);
    const wanted = (oid: Oid): boolean => !excluded.has(oid) && this.first(oid);
    for (const it of include) {
      const end = unwrapTags(this.repo, it.oid);
      for (const t of end.tags) if (!this.off("tag") && wanted(t.oid)) tags.oids.push(t.oid);
      if (end.type === "commit" || end.type === null) continue;
      if (!wanted(end.oid)) continue;
      const path = it.path === "" && this.off(end.type) ? undefined : it.path;
      if (end.type === "blob") (path === undefined ? blobs : this.batch(path, "blob")).oids.push(end.oid);
      else {
        const b = this.batch(path === undefined ? "/tagged-trees" : path === "" ? "" : path + "/", "tree");
        b.oids.push(end.oid);
        if (this.o.sparse && (path === undefined || !this.focused(path))) this.outside.add(end.oid);
        if (path === undefined) this.enqueue(b);
      }
    }
    return [tags, blobs];
  }

  /** Walk through the commits, then look at what else was named. */
  private commits(commits: PathBatch, roots: PathBatch): PathBatch[] {
    const { query: q, repo } = this;
    q.extraHooks = {
      ...q.extraHooks,
      collected: (list) => {
        const { aggressive, prune } = this.o;
        const borders = [...machine.borders(list)];
        // Those that turned out to be excluded count as well.
        const others = machine.strays();
        if (aggressive) others.push(...q.excluded(machine));
        const hidden = [...others, ...borders].map((n) => n.tree);
        if (!prune) for (const t of hidden) this.hideTree(t);
        else if (hidden.length) hideChanged(repo, hidden, list.map((e) => e.node.tree), this.hidden);
        if (aggressive) {
          for (const { oid } of [...others, ...borders]) machine.mentioned(oid);
          for (const { tree } of others) if (this.first(tree)) roots.oids.push(tree);
        }
        return list;
      },
    };
    const machine = q.machine();
    const walk = q.walk(machine);
    let step = walk.next();
    const named = repo.ctx.trace.region("path-walk", "pending-walk", () => this.named());
    for (; !step.done; step = walk.next()) {
      const w = step.value;
      commits.oids.push(w.oid);
      if (w.hidden) this.hidden.add(w.oid);
      if (!(this.off("tree") && this.off("blob")) && this.first(w.tree)) roots.oids.push(w.tree);
    }
    return named;
  }

  private first(oid: Oid): boolean {
    if (this.seen.has(oid)) return false;
    this.seen.add(oid);
    return true;
  }

  private hideTree(tree: Oid): void {
    const todo = [tree];
    for (let oid = todo.pop(); oid !== undefined; oid = todo.pop()) {
      if (this.hidden.has(oid)) continue;
      this.hidden.add(oid);
      // Whoever has the commit is taken to have its trees, even when we lack them.
      const o = this.repo.odb.tryRead(oid);
      if (o?.type !== "tree") continue;
      eachTreeEntry(o.data, this.repo.algo, (kind, child) => {
        if (kind === "tree") todo.push(child);
        else if (kind === "blob") this.hidden.add(child);
      });
    }
  }

  // ---- paths

  private batch(path: BStr, type: "tree" | "blob"): PathBatch {
    let b = this.batches.get(path);
    if (!b) this.batches.set(path, (b = { path, type, oids: [] }));
    return b;
  }

  private enqueue(b: PathBatch): void {
    if (this.queued.has(b.path)) return;
    this.queued.add(b.path);
    (b.type === "blob" ? this.blobs : this.trees).push(b.path);
  }

  private *drain(): Generator<PathBatch> {
    const { blobs, trees } = this;
    const down = (a: BStr, b: BStr): number => (a < b ? 1 : -1);
    while (!this.failed && (blobs.length || trees.length)) {
      const list = blobs.length ? blobs : trees;
      list.sort(down);
      const path = list.pop()!;
      const b = this.batches.get(path)!;
      this.batches.delete(path);
      this.queued.delete(path);
      yield* this.visit(b);
    }
  }

  /** Whether a path that was named or found is among those asked for. */
  private chosen(path: BStr, dir: boolean): boolean {
    const { sparse, sparseTrees } = this.o;
    const { paths } = this.query;
    if (!paths.empty && !paths.matches(path, dir) && !(dir && paths.mayContain(path))) return false;
    if (!sparse) return true;
    if (!dir) return sparse.cone ? sparse.includes(path) : sparse.names(path);
    return !sparseTrees || this.focused(path);
  }

  /** Whether the sparse patterns want something in a directory. */
  private focused(dir: BStr): boolean {
    return !this.o.sparse || this.o.sparse.dir(dir) !== "none";
  }

  private *visit(b: PathBatch): Generator<PathBatch> {
    const { o } = this;
    this.paths++;
    if (!b.oids.length || (o.prune && b.oids.every((x) => this.hidden.has(x)))) {
      if (!this.rest) this.batches.set(b.path, b);
      return;
    }
    const pathless = b.path.startsWith("/");
    const off = this.off(b.type);
    if (b.type !== "tree") {
      const { paths } = this.query;
      if (this.rest && !paths.empty && !paths.matches(b.path)) return;
      const oids = pathless ? b.oids : this.small(b.oids);
      if (oids.length && !(off && (!pathless || o.strict))) yield { ...b, oids };
      return;
    }
    if (!off || (pathless && !o.strict)) yield b;
    if (o.trees === false && o.blobs === false) return;
    for (const oid of b.oids) {
      if (this.failed) return;
      this.enter(oid, b.path === "/tagged-trees" ? "" : b.path);
    }
  }

  private off(type: ObjectType): boolean {
    const { o } = this;
    return (type === "tree" ? o.trees : type === "blob" ? o.blobs : type === "tag" ? o.tags : o.commits) === false;
  }

  private small(blobs: Oid[]): Oid[] {
    const { limit } = this.o;
    if (limit == null) return blobs;
    return blobs.filter((oid) => (this.repo.odb.tryInfo(oid)?.size ?? 0) < limit);
  }

  private enter(tree: Oid, lead: BStr): void {
    const { o, repo } = this;
    if (repo.tooDeep(lead)) throw fatal(TOO_DEEP);
    const got = repo.odb.tryRead(tree);
    if (got?.type !== "tree") {
      repo.ctx.error(`bad tree object ${tree}`);
      this.failed = true;
      return;
    }
    const { data } = got;
    const known = this.hidden.has(tree);
    eachTreeEntry(data, repo.algo, (kind, oid, from, to) => {
      if (kind === "commit" || (kind === "blob" && o.blobs === false)) return;
      if (known) this.hidden.add(oid);
      const seen = this.seen.has(oid);
      if (seen && !this.outside.has(oid)) return;
      const path = lead + bin(data, from, to);
      if (!this.chosen(path, kind === "tree")) return;
      if (kind === "tree" && !this.focused(path)) {
        if (seen) return;
        this.outside.add(oid);
      } else this.outside.delete(oid);
      this.seen.add(oid);
      const b = this.batch(kind === "tree" ? path + "/" : path, kind);
      b.oids.push(oid);
      this.enqueue(b);
    });
  }
}
