import type { Repository } from "../repository.js";
import { isFolded, type Index, type IndexEntry } from "../index/index.js";
import { isDir, S_IFDIR, S_IFGITLINK, S_IFMT, S_IFREG } from "../platform/types.js";
import type { Oid } from "../objects/hash.js";
import { canonMode, MODE_GITLINK, MODE_TREE, TOO_DEEP, type TreeEntry } from "../objects/tree.js";
import { bin, type BStr } from "../util/bytes.js";
import { ExitError, GitError, fatal, isErrno, strerror } from "../util/errors.js";
import { submoduleDirt, submoduleIgnoreRule } from "../submodule/dirty.js";
import { refuseSymlinks } from "../submodule/repo.js";
import type { WorkTree } from "../worktree/worktree.js";
import type { DiffOptions, SubmoduleIgnore } from "./options.js";
import { DIRTY_COMMITS, DIRTY_MODIFIED, DIRTY_UNTRACKED, type DiffPair, type DiffSide, type DiffStatus } from "./types.js";

/** Finding changed paths between two trees, a tree and the index, or the index and the files. */

export function side(path: BStr, mode: number, oid: Oid, more: Partial<DiffSide> = {}): DiffSide {
  return { path, mode, oid, dirty: 0, ...more };
}

function statusOf(a: DiffSide, b: DiffSide): DiffStatus {
  if (a.mode === 0) return "A";
  if (b.mode === 0) return "D";
  return (a.mode & S_IFMT) !== (b.mode & S_IFMT) ? "T" : "M";
}

export class PairList {
  readonly pairs: DiffPair[] = [];
  constructor(
    readonly repo: Repository,
    readonly opts: DiffOptions,
    private readonly counts: ((one: DiffSide, two: DiffSide) => boolean) | null = null,
  ) {}
  private get none(): Oid {
    return this.repo.algo.nullOid;
  }
  push(a: DiffSide, b: DiffSide): void {
    const { opts } = this;
    if (((a.mode || b.mode) & S_IFMT) === S_IFGITLINK && ((a.mode & S_IFMT) === S_IFGITLINK || a.mode === 0) && ((b.mode & S_IFMT) === S_IFGITLINK || b.mode === 0)) {
      if (submoduleRule(this.repo, opts, a.path) === "all") return;
    }
    const [one, two] = opts.reverse ? [b, a] : [a, b];
    if (this.counts?.(one, two) === false) return;
    this.pairs.push({ one, two, status: statusOf(one, two), score: 0, unmodified: a.mode === b.mode && a.oid === b.oid && !a.dirty && !b.dirty && !b.worktree && !a.worktree ? true : undefined });
    opts.found.changes ||= !this.pairs[this.pairs.length - 1]!.unmodified;
  }
  added(b: DiffSide): void {
    this.push(side(b.path, 0, this.none), b);
  }
  removed(a: DiffSide): void {
    this.push(a, side(a.path, 0, this.none));
  }
  unmerged(path: BStr, mode = 0): DiffPair {
    const p: DiffPair = { one: side(path, 0, this.none), two: side(path, mode, this.none, mode ? { worktree: true } : {}), status: "U", score: 0 };
    this.pairs.push(p);
    this.opts.found.changes = true;
    return p;
  }
}

/** How changes inside a submodule are treated: option, then submodule.<name>.ignore, then diff.ignoreSubmodules. */
export function submoduleRule(repo: Repository, opts: DiffOptions, path: BStr): SubmoduleIgnore {
  if (opts.ignoreSubmodules !== null) return opts.ignoreSubmodules;
  return submoduleIgnoreRule(repo, path) ?? opts.submoduleDefault;
}

/** Entries of a tree by path order, reading subtrees only where they differ. */
export function diffTrees(repo: Repository, a: Oid | null, b: Oid | null, opts: DiffOptions, base: BStr = "", into = new PairList(repo, opts)): DiffPair[] {
  const spec = opts.pathspec && !opts.pathspec.empty ? opts.pathspec : null;
  const wanted = (path: BStr, isDir: boolean): boolean => !spec || spec.matches(path, isDir);
  const takes = (dir: BStr): boolean => !spec || spec.matchesTree(dir);
  /** With -t and wildcards every directory is looked at, and shown. */
  const wild = opts.showTrees && spec !== null && spec.items.some((i) => !i.exclude && !i.plain);
  const deep = (path: BStr): boolean => !spec || wild || spec.mayContain(path) || spec.matchesTree(path);
  const read = (oid: Oid | null): TreeEntry[] => (oid === null ? [] : repo.tree(oid));
  const limit = opts.maxDepth;
  const levels = (path: BStr): number => (path === "" ? 0 : path.split("/").length);
  /** --max-depth counts from the paths given, or from the entries of the top; the last path that has to do with a directory decides. */
  const enters = (path: BStr): boolean => {
    if (limit === null) return true;
    if (!spec) return levels(path) <= limit;
    for (const { match } of spec.items.toReversed()) {
      if (match.startsWith(path + "/")) return true;
      if (path === match || path.startsWith(match + "/")) return levels(path) - levels(match) < limit;
    }
    return false;
  };
  /** A directory that leads to a path that was given; also one that is excluded itself. */
  const leads = (path: BStr): boolean => {
    if (!spec) return false;
    if (spec.excludes(path, true)) return !path.includes("/") || !spec.excludes(path.slice(0, path.lastIndexOf("/")), true);
    const dir = path + "/";
    return spec.items.some((i) => !i.exclude && (i.lead.startsWith(dir) || (i.icase && i.lead.toLowerCase().startsWith(dir.toLowerCase()))));
  };
  const show = (x: TreeEntry | null, y: TreeEntry | null, dir: BStr): void => {
    const e = (x ?? y)!;
    const path = dir + e.name;
    const isTree = (z: TreeEntry | null): boolean => z !== null && (z.mode & S_IFMT) === MODE_TREE;
    const mk = (z: TreeEntry | null): DiffSide => side(path, z ? canonMode(z.mode) : 0, z ? z.oid : repo.algo.nullOid);
    if (isTree(x) || isTree(y)) {
      if (opts.recursive && deep(path) && enters(path)) {
        if (opts.showTrees && (wild || takes(path) || leads(path))) into.push(mk(x), mk(y));
        walk(isTree(x) ? x!.oid : null, isTree(y) ? y!.oid : null, path + "/");
      } else if (takes(path) || (!(opts.recursive && limit === null) && leads(path))) into.push(mk(x), mk(y));
      return;
    }
    if (wanted(path, (e.mode & S_IFMT) === S_IFGITLINK)) into.push(mk(x), mk(y));
  };
  const keep = opts.copiesHarder;
  const walk = (x: Oid | null, y: Oid | null, dir: BStr): void => {
    if (x === y && !keep) return;
    if (opts.settled) return;
    if (repo.tooDeep(dir)) throw fatal(TOO_DEEP);
    const l = read(x);
    const r = read(y);
    let i = 0;
    let j = 0;
    const key = (e: TreeEntry): BStr => ((e.mode & S_IFMT) === MODE_TREE ? e.name + "/" : e.name);
    while (i < l.length || j < r.length) {
      const p = l[i];
      const q = r[j];
      if (p && q && p.name === q.name && ((p.mode & S_IFMT) === MODE_TREE) === ((q.mode & S_IFMT) === MODE_TREE)) {
        i++;
        j++;
        if (p.oid === q.oid && p.mode === q.mode && !keep) continue;
        show(p, q, dir);
      } else if (p && (!q || key(p) < key(q))) {
        i++;
        show(p, null, dir);
      } else {
        j++;
        show(null, q!, dir);
      }
    }
  };
  walk(a, b, base);
  return into.pairs;
}

/** Flat list of a tree's files. */
export function listTree(repo: Repository, tree: Oid, each: (path: BStr, mode: number, oid: Oid) => void, base: BStr = "", want?: (dir: BStr) => boolean): void {
  repo.refuseDepth(base);
  for (const e of repo.tree(tree)) {
    const path = base + e.name;
    if ((e.mode & S_IFMT) === MODE_TREE) {
      if (!want || want(path)) listTree(repo, e.oid, each, path + "/", want);
    } else each(path, canonMode(e.mode), e.oid);
  }
}

/** Current state of a tracked path in the work tree, relative to its entry. Null when it is gone. */
export function worktreeSide(repo: Repository, wt: WorkTree, ix: Index, e: IndexEntry, opts: DiffOptions, refresh = false, denied?: (why: string) => void): { changed: boolean; side: DiffSide } | null {
  if (wt.isKnown(ix, e)) return { changed: false, side: side(e.path, e.mode, e.oid) };
  let shut = false;
  const st = wt.lstat(e.path, (why) => {
    shut = true;
    denied?.(why);
  });
  if (shut && denied) return { changed: false, side: side(e.path, e.mode, e.oid) };
  if (!st) return null;
  if ((st.mode & S_IFMT) === 0o040000 && (e.mode & S_IFMT) !== S_IFGITLINK) {
    // A directory took the place of the file; only a repository with a commit counts as something.
    if (wt.gitlinkHead(e.path) === null) return null;
  }
  const t = st.mode & S_IFMT;
  if (t !== S_IFREG && t !== 0o120000 && t !== 0o040000) return null;
  const mode = wt.modeFor(st, e);
  const rule = (e.mode & S_IFMT) === S_IFGITLINK ? submoduleRule(repo, opts, e.path) : null;
  if (rule === "all") return { changed: false, side: side(e.path, e.mode, e.oid) };
  // Where it matters what changed inside, a link in place of a submodule is not followed.
  if (rule !== null && rule !== "dirty" && t === 0o120000 && !opts.quick && (opts.formats.size === 0 || opts.formats.has("patch"))) refuseSymlinks(repo, e.path);
  if (mode === MODE_GITLINK && rule !== null) {
    const head = wt.gitlinkHead(e.path);
    let dirty = 0;
    if (rule !== "dirty") dirty = submoduleDirt(repo, e.path, !(rule === "untracked" || opts.quick));
    if (head !== null && head !== e.oid) dirty |= DIRTY_COMMITS;
    if (!dirty) return { changed: false, side: side(e.path, e.mode, e.oid) };
    // The commit is known unless another one is checked out.
    return { changed: true, side: side(e.path, mode, dirty & DIRTY_COMMITS ? repo.algo.nullOid : e.oid, { worktree: true, dirty }) };
  }
  // Commands that care have refreshed the index; to the others old stat data is a change.
  // What stands in for a blob is not what the file was checked out from.
  if (e.skipWorktree || e.assumeValid || wt.isUnchanged(ix, e, st) || (refresh && repo.odb.replaced(e.oid) === e.oid && wt.refreshEntry(ix, e, st, true))) return { changed: false, side: side(e.path, e.mode, e.oid) };
  return { changed: true, side: side(e.path, mode, repo.algo.nullOid, { worktree: true, dirty: mode === MODE_GITLINK ? DIRTY_COMMITS : 0 }) };
}

/** Receives paths that are to be shown against two versions at once. */
type Combine = (two: DiffSide, parents: DiffSide[]) => void;

export interface IndexFilesOptions extends RefreshOption {
  /** The version of unmerged paths to compare with. */
  stage?: number;
  /** For unmerged paths that both sides have. */
  combine?: Combine;
}

export interface RefreshOption {
  /** Compare contents where stat data differs, and bring the entries up to date that turn out equal. */
  refresh?: boolean;
  /** Has the last word on whether two sides that look different are a change. */
  counts?: (one: DiffSide, two: DiffSide) => boolean;
}

/** Index against the work tree (`git diff-files`, `git diff`). */
export function diffFiles(repo: Repository, ix: Index, wt: WorkTree, opts: DiffOptions, o: IndexFilesOptions = {}): DiffPair[] {
  if (opts.maxDepth !== null) throw fatal("max-depth is not supported for worktree diffs");
  const tell = (path: BStr) => (why: string): void => repo.ctx.err(`${path}: ${why}\n`);
  const out = new PairList(repo, opts, o.counts);
  const entries = ix.rows;
  const spec = opts.pathspec && !opts.pathspec.empty ? opts.pathspec : null;
  for (let i = 0; i < entries.length; i++) {
    let e = entries[i]!;
    if (opts.settled) break;
    if (spec && !spec.matches(e.path, (e.mode & S_IFMT) === S_IFGITLINK)) {
      continue;
    }
    if (e.stage !== 0) {
      const path = e.path;
      const stages: (IndexEntry | null)[] = [null, null, null, null];
      for (; entries[i]?.path === path; i++) stages[entries[i]!.stage] = entries[i]!;
      i--;
      const own = stages[o.stage ?? 2];
      const st = wt.lstat(path, tell(path));
      const [, , ours, theirs] = stages;
      if (o.combine && ours && theirs) {
        const versions = [ours, theirs].map((v) => side(path, v.mode, v.oid));
        const link = (ours.mode & S_IFMT) === S_IFGITLINK;
        const stray = st !== null && isDir(st.mode) && !link && wt.nested(path) === null;
        o.combine(side(path, st && !stray ? wt.modeFor(st) : 0, repo.algo.nullOid, st ? { worktree: true } : {}), versions);
        continue;
      }
      out.unmerged(path, st ? wt.modeFor(st) : 0);
      if (!own) continue;
      e = own;
    }
    if ((e.mode & S_IFMT) === MODE_TREE || e.skipWorktree || e.assumeValid) continue;
    if (e.intentToAdd && opts.itaInvisible !== false) {
      const now = worktreeSide(repo, wt, ix, e, opts, o.refresh, tell(e.path));
      if (now) out.added(now.side);
      else out.removed(side(e.path, e.mode, e.oid));
      continue;
    }
    const now = worktreeSide(repo, wt, ix, e, opts, o.refresh, tell(e.path));
    if (!now) {
      out.removed(side(e.path, e.mode, e.oid));
      continue;
    }
    if (now.changed || opts.copiesHarder) out.push(side(e.path, e.mode, e.oid), now.side);
  }
  return out.pairs;
}

export interface TreeIndexOptions extends RefreshOption {
  cached?: boolean;
  /** -m: treat files missing from the work tree as unchanged. */
  matchMissing?: boolean;
  /** For changed files that both the tree and the index have. */
  combine?: Combine;
}

/** A tree against the index, or against the work tree with the index as a guide (`git diff-index`). */
export function diffTreeIndex(repo: Repository, tree: Oid | null, ix: Index, wt: WorkTree | null, opts: DiffOptions, o: TreeIndexOptions = {}): DiffPair[] {
  if (opts.maxDepth !== null) throw fatal("max-depth is not supported for index diffs");
  const out = new PairList(repo, opts, o.counts);
  const spec = opts.pathspec && !opts.pathspec.empty ? opts.pathspec : null;
  const want = (path: BStr, mode: number): boolean => !spec || spec.matches(path, (mode & S_IFMT) === S_IFGITLINK);
  const old: { path: BStr; mode: number; oid: Oid }[] = [];
  const cacheTree = ix.cacheTree;
  if (!o.cached && !ix.treesFit()) throw new ExitError(128);
  // Directories whose tree id is already known to be equal need no visit when only the index counts.
  const same = new Set<BStr>();
  const folded = new Set<BStr>();
  if (ix.sparse) for (const e of ix.rows) if (isFolded(e)) folded.add(e.path);
  const visit = (oid: Oid, base: BStr, node: typeof cacheTree): void => {
    if (folded.has(base)) return;
    repo.refuseDepth(base);
    // What a replaced top directory has instead is always looked at.
    if (node && node.count >= 0 && node.oid === oid && !opts.copiesHarder && (base !== "" || repo.odb.replaced(oid) === oid)) {
      if (o.cached) {
        same.add(base);
        return;
      }
      if (!ix.sparse) {
        for (const e of ix.under(base.slice(0, -1))) if (want(e.path, e.mode)) old.push({ path: e.path, mode: canonMode(e.mode), oid: e.oid });
        return;
      }
    }
    for (const e of repo.tree(oid)) {
      const path = base + e.name;
      if ((e.mode & S_IFMT) === MODE_TREE) {
        if (!spec || spec.mayContain(path) || spec.matches(path, true)) visit(e.oid, path + "/", node?.children.get(e.name) ?? null);
      } else if (want(path, e.mode)) old.push({ path, mode: canonMode(e.mode), oid: e.oid });
    }
  };
  if (tree !== null) visit(tree, "", cacheTree);
  old.sort((a, b) => (a.path < b.path ? -1 : 1));
  const skipped = (path: BStr): boolean => {
    if (same.size === 0) return false;
    if (same.has("")) return true;
    for (let s = path.indexOf("/"); s >= 0; s = path.indexOf("/", s + 1)) if (same.has(path.slice(0, s + 1))) return true;
    return false;
  };
  const entries = ix.rows;
  let i = 0;
  let k = 0;
  while (i < entries.length || k < old.length) {
    if (opts.settled) break;
    let e: IndexEntry | null = entries[i] ?? null;
    const t = old[k] ?? null;
    if (e && (isFolded(e) ? spec && !spec.mayContain(e.path.slice(0, -1)) : !want(e.path, e.mode))) {
      i++;
      continue;
    }
    if (e && skipped(e.path)) {
      i++;
      continue;
    }
    if (t && (!e || t.path < e.path)) {
      k++;
      out.removed(side(t.path, t.mode, t.oid));
      continue;
    }
    if (e && isFolded(e)) {
      const had = tree === null ? null : repo.treeEntry(tree, e.path);
      const sub = opts.clone();
      sub.found = opts.found;
      sub.recursive = true;
      out.pairs.push(...diffTrees(repo, had?.oid ?? null, e.oid, sub, e.path));
      i++;
      continue;
    }
    e = e!;
    const path = e.path;
    if (e.stage !== 0) {
      while (entries[i + 1]?.path === path) i++;
      if (o.cached || !wt) {
        i++;
        const had = t && t.path === path ? t : null;
        if (had) k++;
        const pair = out.unmerged(path);
        if (had) pair.one = side(path, had.mode, had.oid);
        continue;
      }
    }
    i++;
    const had = t && t.path === path ? t : null;
    if (had) k++;
    if (e.intentToAdd && opts.itaInvisible && o.cached) {
      if (had) out.removed(side(path, had.mode, had.oid));
      continue;
    }
    let now: DiffSide | null = side(path, e.mode, e.oid);
    const looks = !o.cached && wt !== null && !e.skipWorktree && !e.assumeValid;
    if (looks) {
      const w = worktreeSide(repo, wt, ix, e, opts, o.refresh && e.stage === 0);
      if (w) now = w.side;
      else if (!o.matchMissing) now = null;
    }
    if (!now) {
      if (had) out.removed(side(path, had.mode, had.oid));
      continue;
    }
    if (!had) out.added(now);
    else if (o.combine && looks && (now.oid !== had.oid || e.oid !== had.oid)) o.combine({ ...now, worktree: true }, [side(path, e.mode, e.oid), side(path, had.mode, had.oid)]);
    else if (now.oid !== had.oid || now.mode !== had.mode || now.worktree || opts.copiesHarder) out.push(side(path, had.mode, had.oid), now);
  }
  return out.pairs;
}

/** Bytes of one side; empty when it does not exist. */
export function contentOf(repo: Repository | null, s: DiffSide, wt?: WorkTree | null): Uint8Array {
  if (s.data) return s.data;
  if (s.mode === 0 || s.mode === S_IFDIR) return (s.data = new Uint8Array(0));
  if (s.read) return (s.data = s.read());
  if ((s.mode & S_IFMT) === S_IFGITLINK) {
    let text = "Subproject commit ";
    if (s.worktree && wt) text += wt.gitlinkHead(s.path) ?? s.oid;
    else text += s.oid;
    if (s.dirty & (DIRTY_MODIFIED | DIRTY_UNTRACKED)) text += "-dirty";
    return (s.data = strBytes(text + "\n"));
  }
  if (s.worktree && wt) {
    const st = wt.lstat(s.path);
    if (!st) throw new GitError("NOT_FOUND", `unable to read ${s.path}`);
    try {
      return (s.data = wt.readBlob(s.path, st, { check: "warn" }));
    } catch (e) {
      if (!isErrno(e, "EACCES", "EPERM", "EIO")) throw e;
      throw new GitError("FATAL", `cannot hash ${s.path}`, { cause: e, detail: `open("${s.path}"): ${strerror(e)}` });
    }
  }
  if (!repo) throw new GitError("OBJECT_NOT_FOUND", `unable to read ${s.path}`);
  return (s.data = repo.odb.read(s.oid, "blob").data);
}
function strBytes(s: BStr): Uint8Array {
  const b = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i);
  return b;
}

export { bin };
