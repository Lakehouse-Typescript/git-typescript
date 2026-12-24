import { CacheTree, copyStat, isFolded, makeEntry, unfold, type Index, type IndexEntry } from "../index/index.js";
import type { Oid } from "../objects/hash.js";
import { canonMode, MODE_TREE, TOO_DEEP, type TreeEntry } from "../objects/tree.js";
import { isDir, S_IFGITLINK, S_IFMT } from "../platform/types.js";
import type { Repository } from "../repository.js";
import { adviceOn } from "../util/advice.js";
import type { BStr } from "../util/bytes.js";
import { ExitError } from "../util/errors.js";
import { Progress } from "../util/progress.js";
import { PathRules } from "../util/path-safety.js";
import type { SmudgeMeta } from "./convert.js";
import { Ignore } from "./ignore.js";
import { loadSparse, type SparsePatterns } from "./sparse.js";
import { EntryWriter } from "./writer.js";
import type { WorkTree } from "./worktree.js";
import { forgetSubmodules, submodules } from "../submodule/modules.js";
import { moveSubmodule } from "../submodule/move.js";

/** Reading trees into the index and bringing the files along. */

export interface UnpackOptions {
  /** One tree: reset to it. Two: move from the first to the second. Three or more: merge, last two being ours and theirs. */
  trees: readonly (Oid | null)[];
  /** Compare with the index instead of replacing it. */
  merge?: boolean;
  /** Write and remove files. */
  update?: boolean;
  /** Throw away local changes; "untracked" also overwrites files git does not know. */
  reset?: false | "tracked" | "untracked";
  /** Leave the files alone and do not look at them. */
  indexOnly?: boolean;
  /** Resolve more three-way cases without help. */
  aggressive?: boolean;
  /** Keep unmerged entries out of the way of the operation's own checks. */
  skipUnmerged?: boolean;
  /** A missing index says that all files are deleted, not that nothing is checked out yet. */
  keepMissing?: boolean;
  /** Throw conflicted paths away even when local changes are kept. */
  dropUnmerged?: boolean;
  /** Read the tree under this directory (with trailing slash). */
  prefix?: BStr;
  quiet?: boolean;
  dryRun?: boolean;
  /** Command named in "would be overwritten by <command>" messages. */
  command?: string;
  /** Refuse to overwrite ignored files too. */
  keepIgnored?: boolean;
  /** Leave the sparse checkout state of entries as it is. */
  skipSparse?: boolean;
  /** Other sparse patterns than those of the repository. */
  patterns?: SparsePatterns;
  /** Fail when a file needs a real merge. */
  trivialOnly?: boolean;
  /** Say nothing about files that stay outside of the sparse checkout. */
  quietSparse?: boolean;
  /** Return after the first problem. */
  stopEarly?: boolean;
  /** Where the files come from, for filters that ask. */
  origin?: SmudgeMeta;
  /** Show how the update of the files goes. */
  progress?: boolean;
}
/**
 * modified: the file has local changes. overwrite: the index entry has. The
 * rest: what stands in the way of a new, a removed or a bound path.
 * "unseen": we may not look at the path.
 * "merge" only comes with trivialOnly.
 */
export interface UnpackFailure {
  kind: "modified" | "overwrite" | "directory" | "current" | "untracked-overwritten" | "untracked-removed" | "submodule" | "bind" | "merge" | "unseen";
  paths: BStr[];
  /** For "bind": what the tree has, when that is not the same path. */
  entry?: BStr;
}
/** No failures listed: index and files have moved on, but some files could not be written. */
type Trouble = { kind: FailureKind; path: BStr; entry?: BStr };
export type UnpackResult = { ok: true } | { ok: false; failures: UnpackFailure[] };

type FailureKind = UnpackFailure["kind"];

/** What a tree has at a path; DIRECTORY when a directory stands where the others have a file, or a file above the path. */
type Slot = TreeEntry | null | typeof DIRECTORY;
const DIRECTORY = Symbol("directory");

const isTree = (e: TreeEntry): boolean => (e.mode & S_IFMT) === MODE_TREE;
const isLink = (mode: number): boolean => (mode & S_IFMT) === S_IFGITLINK;
const samePlace = (a: IndexEntry, b: IndexEntry): boolean => a.path === b.path && a.stage === b.stage;
const file = (s: Slot): TreeEntry | null => (s === DIRECTORY ? null : s);

class Unpacker {
  /** The index as it was to begin with, or the files of a folded directory while that is visited. */
  private rows: readonly IndexEntry[];
  private out: IndexEntry[] = [];
  /** Files to write, being entries of the result. */
  private readonly writes = new Set<IndexEntry>();
  private readonly removals: { path: BStr; link: boolean }[] = [];
  private readonly failures: Trouble[] = [];
  /** What kept paths from following the sparse patterns. */
  private readonly left: { kind: FailureKind | "unmerged"; path: BStr }[] = [];
  private readonly sparse: SparsePatterns | null;
  private readonly initial: boolean;
  private readonly rules: PathRules;
  private ignore: Ignore | null = null;
  /** Paths leaving the index, for deciding whether a directory can go. */
  private readonly leaving = new Set<BStr>();
  /** Untracked things already reported, so that a directory full of new files counts once. */
  private readonly blamed = new Set<BStr>();

  /** Trouble with paths that are not in the one tree, told after that with paths that are. */
  private readonly later: Trouble[] = [];

  constructor(
    private readonly repo: Repository,
    private readonly ix: Index,
    private readonly wt: WorkTree | null,
    private readonly o: UnpackOptions,
  ) {
    this.sparse = o.skipSparse || !o.update ? null : (o.patterns ?? loadSparse(repo));
    this.rules = new PathRules(repo.config);
    this.initial = !ix.existed && !o.keepMissing;
    if (this.sparse) ix.unfoldWanted(this.sparse);
    this.rows = ix.rows;
  }

  run(): UnpackResult {
    const { o, ix } = this;
    const root = new CacheTree();
    let good = false;
    if (o.prefix !== undefined) this.bind(o.prefix, o.trees[0] ?? null);
    else good = this.walk("", o.trees.slice(), 0, this.rows.length, o.merge ? ix.cacheTree : null, root);
    this.failures.push(...this.later);
    for (const path of this.strays) this.fail("overwrite", path);
    if (this.failures.length === 0) this.applySparse();
    if (this.failures.length) return { ok: false, failures: this.grouped() };
    if (o.dryRun) return { ok: true };
    this.reportLeft();
    if (this.out.some((e, i, all) => i > 0 && samePlace(e, all[i - 1]!))) {
      // A damaged tree can have a name more than once.
      this.out = this.out.filter((e, i, all) => i + 1 === all.length || !samePlace(e, all[i + 1]!));
      if (!o.reset) {
        good = false;
        root.children.clear();
      }
    }
    ix.setRows(this.out, this.out.some(isFolded));
    ix.cacheTree = good || root.children.size ? root : null;
    if (!good) ix.recallTrees();
    ix.changed = true;
    if (!o.merge && o.prefix === undefined) ix.untracked = null;
    if (o.update && this.wt && !this.updateFiles(this.wt)) return { ok: false, failures: [] };
    return { ok: true };
  }

  /** Keep the index, but have the files that the sparse patterns want. */
  retrace(): boolean {
    const { ix, wt } = this;
    this.out = [...ix.rows];
    for (const path of new Set(this.out.filter((e) => e.stage !== 0).map((e) => e.path))) this.left.push({ kind: "unmerged", path });
    this.applySparse();
    this.reportLeft();
    ix.changed = true;
    ix.skipWorktreeUpdated = true;
    return this.updateFiles(wt!);
  }

  /** Failures by kind; just the first one when nobody wants the rest. */
  private grouped(): UnpackFailure[] {
    const { failures } = this;
    if (this.o.stopEarly) {
      // That files need merging only matters when nothing else is in the way.
      const real = failures.filter((x) => x.kind !== "merge");
      const [first, second] = real.length ? real : failures;
      const both = first!.kind === "submodule" && second?.path === first!.path;
      return (both ? [first!, second!] : [first!]).map((f) => ({ kind: f.kind, paths: [f.path], entry: f.entry }));
    }
    const by = new Map<FailureKind, Set<BStr>>();
    for (const f of failures) {
      const l = by.get(f.kind);
      if (l) l.add(f.path);
      else by.set(f.kind, new Set([f.path]));
    }
    return [...by].map(([kind, paths]) => ({ kind, paths: [...paths] }));
  }

  /** Read a tree under a directory, next to everything the index has already. */
  private bind(prefix: BStr, tree: Oid | null): void {
    const { ix } = this;
    const visit = (dir: BStr, id: Oid): void => {
      for (const e of this.repo.tree(id)) {
        const path = dir + e.name;
        if (isTree(e)) {
          if (ix.has(path)) this.failures.push({ kind: "bind", path, entry: "" });
          else visit(path + "/", e.oid);
        } else if (ix.has(path)) this.fail("bind", path);
        // Without files to look after, the directory in the index stays.
        else if (!ix.hasDir(path) || (!this.blind && this.o.update)) this.take(path, e, null);
      }
    };
    if (tree !== null) visit(prefix, tree);
    // A file named like the prefix or a parent of it makes room.
    const given = this.out.length > 0;
    // Looking for things in the way may have unfolded a directory.
    for (const e of ix.rows) if (!this.consumed.has(e.path) && !(given && prefix.startsWith(e.path + "/"))) this.out.push(e);
    this.out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.stage - b.stage));
  }

  // ---- walking

  /**
   * Visit one directory (`dir` ends in "/") in all trees and the index range
   * [lo, hi) below it, in index order. Returns whether the outcome is exactly
   * the last tree, and fills `node` accordingly.
   */
  private walk(dir: BStr, trees: (Oid | null | typeof DIRECTORY)[], lo: number, hi: number, known: CacheTree | null, node: CacheTree): boolean {
    const { rows: entries, repo } = this;
    if (repo.tooDeep(dir)) {
      repo.ctx.error(TOO_DEEP);
      throw new ExitError(128);
    }
    const from = this.out.length;
    const n = trees.length;
    const last = trees[n - 1]!;
    const lists = trees.map((t) => (typeof t !== "string" ? [] : n > 1 ? withoutTwins(this.repo.tree(t)) : this.repo.tree(t)));
    const at: number[] = new Array(n).fill(0);
    let i = lo;
    let exact = typeof last === "string";
    const keyOf = (e: TreeEntry): BStr => (isTree(e) ? e.name + "/" : e.name);
    for (;;) {
      // The smallest name among all lists; directories sort as "name/", like the index does.
      let key: BStr | null = null;
      for (let t = 0; t < n; t++) {
        const e = lists[t]![at[t]!];
        if (!e) continue;
        const k = keyOf(e);
        if (key === null || k < key) key = k;
      }
      while (i < hi && this.consumed.has(entries[i]!.path)) i++;
      if (i < hi) {
        const rest = entries[i]!.path;
        const s = rest.indexOf("/", dir.length);
        const k = s < 0 ? rest.slice(dir.length) : rest.slice(dir.length, s + 1);
        if (key === null || k < key) key = k;
      }
      if (key === null) break;
      const deep = key.endsWith("/");
      const name = deep ? key.slice(0, -1) : key;
      const slots: Slot[] = new Array(n);
      for (let t = 0; t < n; t++) {
        const e = lists[t]![at[t]!];
        if (e && e.name === name && isTree(e) === deep) {
          slots[t] = e;
          at[t]!++;
        } else {
          slots[t] = trees[t] === DIRECTORY || hasOther(lists[t]!, at[t]!, name, deep) ? DIRECTORY : null;
        }
      }
      const path = dir + key;
      let end = i;
      if (deep) while (end < hi && entries[end]!.path.startsWith(path)) end++;
      else while (end < hi && entries[end]!.path === path) end++;
      if (deep) {
        const mark = this.out.length;
        const kid = new CacheTree();
        const old = known?.children.get(name) ?? null;
        const ids = slots.map((s) => (s === DIRECTORY ? s : s === null ? null : s.oid));
        const row = end > i && isFolded(entries[i]!) && entries[i]!.path === path ? entries[i]! : null;
        const ok = row
          ? this.wholeDirectory(row, ids, kid)
          : this.settled(ids, old, i, end)
            ? this.keepAll(i, end, old!, kid)
            : this.walk(path, ids, i, end, old, kid);
        if (kid.count >= 0 || kid.children.size) node.children.set(name, kid);
        if (this.out.length > mark) this.uncover(dir + name, mark);
        // A directory that is gone from the last tree must have left nothing behind.
        if (ids[n - 1] === null ? this.out.length !== mark : !ok) exact = false;
      } else {
        if (!this.decide(path, slots, i, end)) exact = false;
      }
      i = end;
    }
    if (exact) {
      node.count = this.out.length - from;
      node.oid = last as Oid;
    }
    return exact;
  }

  /** A directory in one row of the index stays one if the trees agree about all that is in it. */
  private wholeDirectory(row: IndexEntry, ids: (Oid | null | typeof DIRECTORY)[], node: CacheTree): boolean {
    const { o } = this;
    const last = ids[ids.length - 1]!;
    if (!o.merge) return this.walk(row.path, ids, 0, 0, null, node);
    // Two trees, and a file takes the place of the directory: that settles it.
    if (ids.length === 2 && last === DIRECTORY && this.sparse) return false;
    const oid = this.mergeWhole(row.oid, ids);
    if (oid === undefined || (oid !== row.oid && o.update && !this.sparse)) {
      const outer = this.rows;
      this.rows = unfold([row], null, (id) => this.repo.tree(id));
      const exact = this.walk(row.path, ids, 0, this.rows.length, null, node);
      this.rows = outer;
      return exact;
    }
    if (oid === null) return last === null;
    this.out.push(oid === row.oid ? row : { ...row, oid });
    node.oid = oid;
    node.count = 1;
    return oid === last;
  }

  /** What becomes of a whole directory. Undefined when its files have to be looked at one by one. */
  private mergeWhole(now: Oid, ids: (Oid | null | typeof DIRECTORY)[]): Oid | null | undefined {
    const known = ids.filter((id) => id !== DIRECTORY);
    if (known.length < ids.length) return undefined;
    const theirs = known.at(-1)!;
    if (known.length === 1) return theirs;
    const [base, ours] = known;
    if (known.length === 2) return base === now ? theirs : base === theirs || now === theirs ? now : undefined;
    if (ours !== now || theirs === null || known.length > 3) return undefined;
    return base === ours ? theirs : theirs === ours || theirs === base ? now : undefined;
  }

  /** A directory replaces a file of the same name and stage that was put in the result before it. */
  private uncover(path: BStr, below: number): void {
    for (let i = below - 1; i >= 0 && this.out[i]!.path.startsWith(path); i--) {
      const { path: p, stage } = this.out[i]!;
      if (p !== path) continue;
      let k = below;
      while (k < this.out.length && this.out[k]!.stage !== stage) k++;
      if (k === this.out.length) continue;
      this.writes.delete(this.out[i]!);
      this.out.splice(i, 1);
      below--;
    }
  }

  /** All trees and the index agree on a directory, and nobody wants its files looked at. */
  private settled(ids: (Oid | null | typeof DIRECTORY)[], known: CacheTree | null, lo: number, hi: number): boolean {
    if (this.consumed.size && this.consumed.has(this.rows[lo]?.path ?? "")) return false;
    if (!known || known.count !== hi - lo || known.count <= 0 || this.sparse) return false;
    if (this.o.reset && this.o.update) return false;
    return ids.every((x) => x === known.oid) && (ids.length > 1 || !this.repo.odb.replacements?.().size);
  }
  private keepAll(lo: number, hi: number, old: CacheTree, into: CacheTree): boolean {
    for (let i = lo; i < hi; i++) this.out.push(this.rows[i]!);
    into.count = old.count;
    into.oid = old.oid;
    for (const [k, v] of old.children) into.children.set(k, v);
    return true;
  }

  // ---- deciding about one path

  /** Returns whether the result has exactly what the last tree has here. */
  private decide(path: BStr, slots: Slot[], lo: number, hi: number): boolean {
    const { o } = this;
    const want = file(slots[slots.length - 1]!);
    const before = this.out.length;
    const { rows: entries } = this;
    let cur: IndexEntry | null = null;
    if (hi > lo) {
      if (entries[lo]!.stage !== 0) {
        if (!this.unmerged(path, slots, lo, hi)) return false;
        return this.isExactly(before, want);
      }
      cur = entries[lo]!;
    }
    if (!o.merge) this.plain(path, slots);
    else if (slots.length === 1) this.oneWay(path, want, cur);
    else if (slots.length === 2) this.twoWay(path, file(slots[0]!), want, cur);
    else this.threeWay(path, slots, cur);
    return this.isExactly(before, want);
  }
  private isExactly(before: number, want: TreeEntry | null): boolean {
    const n = this.out.length - before;
    if (want === null) return n === 0;
    const e = this.out[before];
    return n === 1 && e!.stage === 0 && !e!.intentToAdd && e!.oid === want.oid && e!.mode === canonMode(want.mode);
  }

  /** Entries in place of conflicts. Their files are there already, whatever the sparse patterns say. */
  private readonly resolved = new Set<IndexEntry>();

  /** Conflicted paths: put aside, thrown away by a reset, or a reason to stop. */
  private unmerged(path: BStr, slots: Slot[], lo: number, hi: number): boolean {
    const { o } = this;
    if (o.merge && o.skipUnmerged) {
      for (let i = lo; i < hi; i++) this.out.push(this.rows[i]!);
      return true;
    }
    if (o.merge && !o.reset && !o.dropUnmerged) {
      this.fail("overwrite", path);
      return false;
    }
    const want = file(slots[slots.length - 1]!);
    if (!o.merge) {
      this.plain(path, slots);
      return true;
    }
    const known = this.failures.length;
    if (!this.freeOfFiles(path, want?.mode ?? 0)) {
      if (!want) this.later.push(...this.failures.splice(known));
      return true;
    }
    if (want) {
      this.push(path, want, null, true);
      const e = this.out.at(-1)!;
      e.skipWorktree = false;
      this.resolved.add(e);
    } else {
      this.leaving.add(path);
      this.drop(path, isLink(this.rows[lo]!.mode));
    }
    return true;
  }

  /** Without -m the trees simply replace the index, later ones covering earlier ones. */
  private plain(path: BStr, slots: Slot[]): void {
    for (let i = slots.length - 1; i >= 0; i--) {
      const e = file(slots[i]!);
      if (e) return void this.out.push(this.entry(path, e));
    }
  }

  private oneWay(path: BStr, want: TreeEntry | null, cur: IndexEntry | null): void {
    if (!want) {
      const known = this.failures.length;
      if (cur) this.remove(path, cur);
      this.later.push(...this.failures.splice(known));
      return;
    }
    if (cur && this.matches(cur, want)) this.keep(cur, true);
    else this.take(path, want, cur);
  }

  private twoWay(path: BStr, old: TreeEntry | null, want: TreeEntry | null, cur: IndexEntry | null): void {
    if (!cur) {
      if (!want) {
        if (old) this.remove(path, null, isLink(old.mode));
      } else if (!old || this.initial) this.take(path, want, null);
      else if (!sameEntry(old, want)) this.fail("overwrite", path);
      return;
    }
    const isOld = old !== null && this.matches(cur, old);
    const isNew = want !== null && this.matches(cur, want);
    if (isNew || (!old && !want) || (old && want && sameEntry(old, want))) this.keep(cur);
    else if (isOld && !want) this.remove(path, cur);
    else if (isOld && want) this.take(path, want, cur);
    else this.fail("overwrite", path);
  }

  private threeWay(path: BStr, slots: Slot[], cur: IndexEntry | null): void {
    const n = slots.length;
    if (cur && slots.every((x) => file(x) === null)) {
      if (slots.includes(DIRECTORY)) this.fail("overwrite", path);
      else this.strays.push(path);
      return;
    }
    const bases = slots.slice(0, n - 2).map(file);
    const ours = file(slots[n - 2]!);
    const theirs = file(slots[n - 1]!);
    const noBase = slots.slice(0, n - 2).some((b) => b === null);
    const old = (side: Slot): boolean => slots.slice(0, n - 2).some((b) => b !== DIRECTORY && sameEntry(b, file(side)));
    const oursOld = old(slots[n - 2]!);
    const theirsOld = old(slots[n - 1]!);
    const curIs = (e: TreeEntry | null): boolean => (cur === null ? true : e !== null && this.matches(cur, e));

    // undefined: needs a real merge. null: the path goes.
    let result: TreeEntry | null | undefined;
    // Each side equals a different base: one of them took back what the other did.
    const crossed = oursOld && theirsOld && !sameEntry(ours, theirs);
    if (!ours && !theirs && bases.some((b) => b === null)) result = null;
    else if (ours && theirs && sameEntry(ours, theirs)) result = ours;
    else if (!crossed) {
      if (noBase && !ours && theirs && slots[n - 2] !== DIRECTORY) result = theirs;
      else if (noBase && ours && !theirs && slots[n - 1] !== DIRECTORY) result = ours;
      else if (ours && theirs && theirsOld) result = ours;
      else if (ours && theirs && oursOld) result = theirs;
    }
    if (result === undefined && this.o.aggressive && ((!ours && !theirs) || (!ours && theirsOld) || (!theirs && oursOld))) result = null;

    if (result === null) {
      if (cur && !curIs(ours)) this.fail("overwrite", path);
      else if (cur) this.remove(path, cur);
      return;
    }
    if (result) {
      if (cur && this.matches(cur, result)) {
        this.keep(cur);
        return;
      }
      if (!curIs(ours)) {
        this.fail("overwrite", path);
        return;
      }
      this.take(path, result, cur);
      return;
    }
    if (!curIs(ours)) {
      this.fail("overwrite", path);
      return;
    }
    if (cur && !this.clean(cur)) {
      this.fail("modified", path);
      return;
    }
    if (this.o.trivialOnly) {
      this.fail("merge", path);
      return;
    }
    const base = crossed ? null : (bases.find((b) => b !== null) ?? null);
    if (base) this.out.push(this.entry(path, base, 1));
    if (ours) this.out.push(this.entry(path, ours, 2));
    if (theirs) this.out.push(this.entry(path, theirs, 3));
  }

  // ---- outcomes

  private matches(cur: IndexEntry, e: TreeEntry): boolean {
    return cur.oid === e.oid && cur.mode === canonMode(e.mode);
  }
  private entry(path: BStr, e: TreeEntry, stage = 0): IndexEntry {
    if (!this.rules.ok(path, e.mode)) throw fatalPath(this.repo, path);
    return makeEntry(path, canonMode(e.mode), e.oid, stage);
  }

  /** The entry stays. A reset to one tree also restores the file. */
  private keep(cur: IndexEntry, restore = false): void {
    this.out.push(cur);
    const { o, wt } = this;
    if (!restore || !o.update || !wt || cur.skipWorktree) return;
    if (isLink(cur.mode)) {
      if (wt.recurse ? this.settledLink(cur) : o.reset && !isDir(wt.lstat(cur.path)?.mode ?? 0)) this.writes.add(cur);
      return;
    }
    if (!o.reset || wt.isKnown(this.ix, cur)) return;
    const st = wt.lstat(cur.path, () => {});
    if (!st || !wt.isUnchanged(this.ix, cur, st)) this.writes.add(cur);
  }

  /** The path gets new content. */
  private take(path: BStr, want: TreeEntry, cur: IndexEntry | null): void {
    if (cur) {
      if (!this.clean(cur)) {
        this.fail("modified", path);
        return;
      }
      if (isLink(cur.mode) && (!this.settledLink(cur) || (isLink(want.mode) && !this.canMove(path, cur.oid, want.oid, !!this.o.reset)))) return;
      this.push(path, want, cur, true);
      return;
    }
    if (this.wanted(path)) {
      if (isLink(want.mode) && this.wt?.recurse && this.wt.isRealDir(path) && this.wt.nested(path) !== null) {
        if (!this.o.reset && (!this.canMove(path, want.oid, null) || !this.canMove(path, null, want.oid))) return;
      } else if (this.sparse === null && !this.vacant(path, "untracked-overwritten", isLink(want.mode))) return;
      if (!isLink(want.mode) && !this.blind && this.o.update && this.wt!.abs(path) === this.repo.ctx.startDir) {
        this.fail("current", path);
        return;
      }
    }
    // In a sparse checkout a new file starts out absent; applySparse brings it in.
    this.push(path, want, null, this.sparse === null);
  }
  private push(path: BStr, want: TreeEntry, cur: IndexEntry | null, write: boolean): void {
    const e = this.entry(path, want);
    if (cur) {
      e.skipWorktree = cur.skipWorktree;
      if (isLink(e.mode) && isLink(cur.mode)) copyStat(e, cur);
    } else e.skipWorktree = this.sparse !== null;
    this.out.push(e);
    if (write) this.writes.add(e);
  }

  /** The path goes. */
  private remove(path: BStr, cur: IndexEntry | null, link = false): void {
    if (cur) {
      if (!this.clean(cur)) {
        if (this.givenUp(path)) return;
        this.fail(this.wt!.isRealDir(path) && this.holdsUntracked(path) ? "directory" : "modified", path);
        return;
      }
      if (this.o.reset && !this.freeOfFiles(path, cur.mode)) return;
      if (isLink(cur.mode) && !this.o.reset && !((!this.o.update || this.canMove(path, cur.oid, null)) && this.settledLink(cur))) return;
      this.leaving.add(path);
      if (!cur.skipWorktree || this.sparse === null) this.drop(path, isLink(cur.mode));
      return;
    }
    if (this.wanted(path)) this.vacant(path, "untracked-removed", link);
  }
  private drop(path: BStr, link = false): void {
    this.removals.push({ path, link });
  }

  private wanted(path: BStr): boolean {
    return this.sparse === null || this.sparse.includes(path);
  }

  private fail(kind: FailureKind, path: BStr): void {
    this.blamed.add(path);
    this.failures.push({ kind, path });
  }

  // ---- looking at files

  private get blind(): boolean {
    return !!this.o.indexOnly || this.wt === null;
  }

  /** Whether a tracked file holds nothing that would be lost. Even a reset spares changes that we were told not to look for. */
  private clean(cur: IndexEntry): boolean {
    if (this.blind || isLink(cur.mode) || (!cur.skipWorktree && ((this.o.reset && !cur.assumeValid) || this.wt!.isKnown(this.ix, cur)))) return true;
    let shut = false;
    const st = this.wt!.lstat(cur.path, () => (shut = true));
    if (shut) return false;
    return st ? this.wt!.isUnchanged(this.ix, cur, st) : cur.skipWorktree || !this.wt!.blocked(cur.path);
  }
  /** Entries below a directory that has to make way for a file; they are gone before their turn comes. */
  private readonly consumed = new Set<BStr>();
  /** Entries that no tree knows. */
  private readonly strays: BStr[] = [];

  /** Whether an untracked file at or above `path` leaves room for it. A submodule can go into any directory. */
  private vacant(path: BStr, kind: "untracked-overwritten" | "untracked-removed", link = false): boolean {
    const { wt, o } = this;
    if (this.blind || !wt || o.reset === "untracked" || !o.update) return true;
    for (let s = path.indexOf("/"); s >= 0; s = path.indexOf("/", s + 1)) {
      const up = path.slice(0, s);
      if (wt.isRealDir(up)) continue;
      const st = this.repo.ctx.fs.lstat(wt.abs(up));
      if (!st) return true;
      return this.expendable(up, false) || this.blame(kind, up);
    }
    let shut = false;
    const st = wt.lstat(path, () => (shut = true));
    if (shut) return this.blame("unseen", path);
    if (!st) return true;
    if (isDir(st.mode)) return link || this.clearDirectory(path);
    return this.expendable(path, false) || this.blame(kind, path);
  }
  /** False after a complaint when a reset would lose untracked files in a directory that took the place of a file. */
  private freeOfFiles(path: BStr, mode: number): boolean {
    if (this.o.reset === "untracked" || isLink(mode) || this.blind || !this.o.update) return true;
    const st = this.wt!.lstat(path);
    return !st || !isDir(st.mode) || this.clearDirectory(path);
  }
  private blame(kind: FailureKind, path: BStr): false {
    if (!this.blamed.has(path)) this.fail(kind, path);
    return false;
  }

  /** Files leaving the index have been checked already, and ignored ones may be overwritten. */
  private expendable(path: BStr, isDirectory: boolean): boolean {
    if (this.leaving.has(path)) return true;
    if (this.o.keepIgnored) return false;
    this.ignore ??= new Ignore(this.repo, { standard: true, index: () => this.ix });
    return this.ignore.ignored(path, isDirectory);
  }

  /**
   * A directory makes way for a file when it holds only unchanged tracked
   * files. When something like "name.c" sorts between the two, the files are
   * left to be decided one by one.
   */
  private clearDirectory(path: BStr): boolean {
    const inside = this.ix.next(path)?.path.startsWith(path + "/") ? this.ix.under(path) : [];
    const dirty = inside.find((e) => !this.clean(e));
    if (dirty) {
      this.fail("modified", dirty.path);
      return false;
    }
    if (this.wt!.nested(path) !== null || this.holdsUntracked(path)) {
      this.fail("directory", path);
      return false;
    }
    for (const e of inside) {
      this.consumed.add(e.path);
      this.leaving.add(e.path);
      if (!e.skipWorktree || this.sparse === null) this.drop(e.path, isLink(e.mode));
    }
    return true;
  }
  /** Whether a file in place of one of its directories is a problem already. */
  private givenUp(path: BStr): boolean {
    for (let s = path.indexOf("/"); s >= 0; s = path.indexOf("/", s + 1)) if (this.blamed.has(path.slice(0, s))) return !this.wt!.isRealDir(path.slice(0, s));
    return false;
  }
  private holdsUntracked(dir: BStr): boolean {
    for (const d of this.repo.ctx.fs.readdir(this.wt!.abs(dir))) {
      const path = `${dir}/${d.name}`;
      if (d.kind === "dir") {
        if (this.ix.has(path)) continue;
        if (this.expendable(path, true)) continue;
        if (this.holdsUntracked(path)) return true;
      } else if (!this.ix.has(path) && !this.expendable(path, false)) return true;
    }
    return false;
  }

  // ---- sparse checkout

  /** Bring the skip-worktree bits in line with the patterns, with the file changes that follow. */
  private applySparse(): void {
    const { sparse, wt, o } = this;
    if (!sparse || !wt || !o.update) return;
    for (const e of this.out) {
      if (e.stage !== 0 || isFolded(e) || this.resolved.has(e)) continue;
      const skip = !sparse.includes(e.path);
      if (skip === e.skipWorktree) {
        if (skip) this.writes.delete(e);
      } else if (!skip) {
        e.skipWorktree = false;
        this.blamed.clear();
        if (this.writes.has(e) || this.vacant(e.path, "untracked-overwritten", isLink(e.mode))) this.writes.add(e);
        else {
          const st = wt.lstat(e.path);
          if (st) wt.refreshEntry(this.ix, e, st);
          e.upToDate = true;
        }
      } else if (this.blind || this.writes.delete(e) || this.clean(e)) {
        e.skipWorktree = true;
        this.drop(e.path, isLink(e.mode));
      } else this.fail("modified", e.path);
    }
    // Files in the way stay as they are, but that does not stop anything.
    this.left.push(...this.failures.splice(0));
  }
  private reportLeft(): void {
    const { left, repo } = this;
    if (!left.length || this.o.quietSparse) return;
    const plain = this.o.stopEarly === true || this.o.command === undefined;
    for (const [kind, line, text] of LEFT) {
      const paths = left.filter((f) => f.kind === kind).map((f) => f.path);
      if (!paths.length) continue;
      if (plain) for (const p of paths) repo.ctx.error(line.replace("%s", () => p));
      else repo.ctx.warning(`${text}:\n${paths.map((p) => `\t${p}\n`).join("")}`);
    }
    if (!plain) repo.ctx.err("After fixing the above paths, you may want to run `git sparse-checkout reapply`.\n");
  }

  // ---- files

  private updateFiles(wt: WorkTree): boolean {
    const { o } = this;
    const entries = this.out.filter((e) => this.writes.has(e) && !(e.skipWorktree && this.sparse !== null));
    const [title, total] = ["Updating files", this.removals.length + entries.length];
    const progress = o.progress ? Progress.delayed(this.repo.ctx, title, total) : Progress.open(this.repo.ctx, false, title, total);
    const writer = new EntryWriter(wt, { origin: o.origin, progress, showLate: o.progress });
    wt.useIndex(this.ix);
    wt.writing = "checkout";
    // What leaves is looked up in .gitmodules as it was, what comes in the new one.
    if (wt.recurse && this.removals.some((r) => r.link)) submodules(this.repo);
    for (const { path, link } of this.removals) {
      wt.remove(path, { link });
      writer.step();
    }
    wt.forgetMade();
    const modules = this.ix.get(".gitmodules");
    if (modules && this.writes.has(modules) && !modules.skipWorktree) {
      wt.checkout(modules, { force: true });
      writer.step();
      forgetSubmodules(this.repo);
    }
    writer.prepare(entries);
    for (const e of entries) if (e !== modules) writer.add(e);
    const good = writer.finish();
    wt.writing = "checkin";
    this.ix.workTreeUpdated = true;
    return good;
  }

  // ---- submodules

  /** Whether a submodule can go from one commit to another. */
  private canMove(path: BStr, from: Oid | "HEAD" | null, to: Oid | null, force = false): boolean {
    const { wt } = this;
    if (!wt?.recurse || moveSubmodule(this.repo, path, from, to, { dryRun: true, force, superPrefix: wt.superPrefix })) return true;
    this.fail("submodule", path);
    return false;
  }
  /** Whether the submodule can be moved from what it has to what the index says. */
  private settledLink(cur: IndexEntry): boolean {
    if (this.blind || this.o.reset || this.canMove(cur.path, "HEAD", cur.oid)) return true;
    this.fail("modified", cur.path);
    return false;
  }
}

/** The entries of a tree without directories that share their name with a file or a submodule, which only damaged trees have. */
function withoutTwins(list: TreeEntry[]): TreeEntry[] {
  const twin = (e: TreeEntry, i: number): boolean => {
    if (!isTree(e)) return false;
    // Nothing but longer names comes between the two.
    for (let k = i - 1; k >= 0 && list[k]!.name.startsWith(e.name); k--) if (list[k]!.name === e.name) return true;
    return false;
  };
  return list.some(twin) ? list.filter((e, i) => !twin(e, i)) : list;
}

function fatalPath(repo: Repository, path: BStr): Error {
  repo.ctx.error(`invalid path '${path}'`);
  return new ExitError(128);
}

/** Whether a list has the same name as the other sort of entry. */
function hasOther(list: TreeEntry[], at: number, name: BStr, deep: boolean): boolean {
  // "name" sorts before "name/", with only a few names such as "name.c" between them.
  if (deep) {
    for (let i = at - 1; i >= 0; i--) {
      const e = list[i]!;
      if (e.name === name) return !isTree(e);
      if (!e.name.startsWith(name)) return false;
    }
    return false;
  }
  for (let i = at; i < list.length; i++) {
    const e = list[i]!;
    if (e.name === name) return isTree(e);
    if (!e.name.startsWith(name)) return false;
  }
  return false;
}
function sameEntry(a: TreeEntry | null, b: TreeEntry | null): boolean {
  return a === null || b === null ? a === b : a.oid === b.oid && canonMode(a.mode) === canonMode(b.mode);
}

/** Changes `ix` in memory (the caller writes it) and, with `update`, the files. Nothing changes on failure. */
export function unpackTrees(repo: Repository, ix: Index, wt: WorkTree | null, o: UnpackOptions): UnpackResult {
  return new Unpacker(repo, ix, wt, o).run();
}

/** Check out what sparse patterns want and remove the rest. Changes `ix` in memory; false when some files could not be written. */
export function followSparse(repo: Repository, ix: Index, wt: WorkTree, patterns: SparsePatterns, progress = false): boolean {
  ix.unfoldWanted(patterns);
  ix.foldAnew();
  return new Unpacker(repo, ix, wt, { trees: [], update: true, patterns, command: "sparse-checkout", progress }).retrace();
}

const ORDER: FailureKind[] = ["unseen", "overwrite", "modified", "directory", "current", "untracked-overwritten", "untracked-removed", "submodule", "bind", "merge"];

/** The messages git prints for refused operations. `command` null: one plain line for the first problem, as read-tree does. */
export function reportFailures(repo: Repository, failures: readonly UnpackFailure[], command: string | null, superPrefix: BStr = ""): void {
  const { ctx } = repo;
  if (failures.length === 0) return;
  if (command === null) {
    if (failures.length > 1) reportFailures(repo, failures.slice(0, -1), null, superPrefix);
    const f = failures[failures.length - 1]!;
    const path = superPrefix + f.paths[0]!;
    if (f.kind === "merge") ctx.error("Merge requires file-level merging");
    else if (f.kind === "bind") ctx.error(`Entry '${f.entry ?? path}' overlaps with '${path}'.  Cannot bind.`);
    else ctx.error(PLAIN[f.kind]!.replace("%s", () => path));
    return;
  }
  const advice = adviceOn(ctx, repo.config, "commitBeforeMerge");
  const next = command === "checkout" ? "switch branches" : command;
  const list = (paths: readonly BStr[]): BStr => paths.map((p) => `\t${p}\n`).join("");
  if (failures.every((f) => f.kind === "unseen")) {
    for (const f of failures) for (const path of f.paths) reportFailures(repo, [{ kind: f.kind, paths: [path] }], null);
    return;
  }
  const sorted = [...failures].sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind));
  for (const f of sorted) {
    const tail = (verb: string): string => (advice ? `Please ${verb} them before you ${next}.` : "");
    const paths = list(f.paths);
    switch (f.kind) {
      case "overwrite":
      case "modified":
        ctx.error(`Your local changes to the following files would be overwritten by ${command}:\n${paths}${tail("commit your changes or stash")}`);
        break;
      case "directory":
        ctx.error(`Updating the following directories would lose untracked files in them:\n${paths}`);
        break;
      case "current":
        ctx.error(`Refusing to remove the current working directory:\n${paths}`);
        break;
      case "untracked-overwritten":
      case "untracked-removed":
        ctx.error(`The following untracked working tree files would be ${f.kind.slice(10)} by ${command}:\n${paths}${tail("move or remove")}`);
        break;
      case "submodule":
        ctx.error(`Cannot update submodule:\n${paths}`);
        break;
      default:
        for (const p of f.paths) reportFailures(repo, [{ kind: f.kind, paths: [p] }], null);
    }
  }
  ctx.err("Aborting\n");
}
const PLAIN: Partial<Record<FailureKind, string>> = {
  overwrite: "Entry '%s' would be overwritten by merge. Cannot merge.",
  modified: "Entry '%s' not uptodate. Cannot merge.",
  directory: "Updating '%s' would lose untracked files in it",
  current: "Refusing to remove '%s' since it is the current working directory.",
  "untracked-overwritten": "Untracked working tree file '%s' would be overwritten by merge.",
  "untracked-removed": "Untracked working tree file '%s' would be removed by merge.",
  submodule: "Submodule '%s' cannot checkout new HEAD.",
  unseen: "cannot stat '%s': Permission denied",
};
/** One line, or the start of a list, about files that the sparse patterns do not move. */
const LEFT: readonly (readonly [FailureKind | "unmerged", string, string])[] = [
  ["modified", "Path '%s' not uptodate; will not remove from working tree.", "The following paths are not up to date and were left despite sparse patterns"],
  ["unmerged", "%s", "The following paths are unmerged and were left despite sparse patterns"],
  ["untracked-overwritten", "Path '%s' already present; will not overwrite with sparse update.", "The following paths were already present and thus not updated despite sparse patterns"],
];
