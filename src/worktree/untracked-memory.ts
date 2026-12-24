import { fillStat, type StatData } from "../index/entry.js";
import { newUntrackedCache, untrackedPlace, type Index } from "../index/index.js";
import { CachedDir, COLLAPSED, type RuleFile, type UntrackedCache } from "../index/untracked-cache.js";
import type { Oid } from "../objects/hash.js";
import type { Stat } from "../platform/types.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import type { Ignore } from "./ignore.js";
import type { WorkTree } from "./worktree.js";

/**
 * The untracked cache in use. What it says about a directory counts as long as the
 * directory has the same stat data and the ignore files above it have not changed.
 */
export class UntrackedMemory {
  readonly root: CachedDir;
  /** Directories known to be right in this run. */
  private readonly settled = new Set<CachedDir>();
  /** Children from before, while a directory is read again. */
  private readonly before = new Map<CachedDir, Map<BStr, CachedDir>>();
  created = 0;
  newRules = 0;
  newDirs = 0;
  opened = 0;

  private constructor(
    private readonly repo: Repository,
    private readonly ix: Index,
    private readonly wt: WorkTree,
    private readonly cache: UntrackedCache,
    /** Nothing was known before. */
    readonly fresh: boolean,
    /** A file system monitor reported what changed, so nothing else needs to be checked. */
    private readonly told: boolean,
  ) {
    this.root = cache.root ??= new CachedDir("");
  }

  /** The cache for a listing of the whole work tree, or null when there is none that fits. */
  static open(repo: Repository, ix: Index, wt: WorkTree, collapse: boolean): UntrackedMemory | null {
    ix.askMonitor();
    let cache = ix.untracked;
    if (!cache || ix.sparse || repo.ctx.envBool("GIT_DISABLE_UNTRACKED_CACHE", false)) return null;
    if (!cache.places.includes(untrackedPlace(repo))) {
      repo.ctx.warning("untracked cache is disabled on this system or location");
      return null;
    }
    const flags = collapse ? COLLAPSED : 0;
    if (cache.flags !== flags) {
      // Another way of listing is only worth remembering when it is the usual one.
      const usual = newUntrackedCache(repo);
      if (usual.flags !== flags) return null;
      ix.untracked = cache = usual;
    }
    return new UntrackedMemory(repo, ix, wt, cache, cache.root === null, (ix.monitor?.complete ?? false) && !cache.doubtful);
  }

  /** Whether the index should be written for what was learned. */
  get worthSaving(): boolean {
    return this.fresh || (this.newRules + this.newDirs + this.opened > 0 && this.repo.ctx.envBool("GIT_FORCE_UNTRACKED_CACHE", false));
  }

  // ---- ignore files

  /** See whether the patterns for the whole work tree are the same as before. */
  checkOuterRules(ignore: Ignore): void {
    const { cache, repo } = this;
    const same = [this.sameFile(cache.exclude, repo.gitPath("info/exclude")), ignore.excludesFile === null || this.sameFile(cache.excludesFile, ignore.excludesFile)];
    if (!same.every((x) => x)) this.drop(this.root);
  }
  private sameFile(f: RuleFile, path: BStr): boolean {
    this.cache.checked.add(f);
    const { fs } = this.repo.ctx;
    const st = fs.stat(path);
    if (st && f.oid !== null && this.matches(f.stat, st)) return true;
    const oid = st ? this.idOf(fs.readFile(path)) : null;
    if (st) fillStat(f.stat, st);
    if (oid === f.oid) return true;
    f.oid = oid;
    this.newRules++;
    return false;
  }
  /** Other programs on the same index expect the id to count a newline at the end of any rules. */
  private idOf(data: Uint8Array): Oid {
    if (data.length === 0) return this.repo.algo.emptyBlob;
    const text = new Uint8Array(data.length + 1);
    text.set(data);
    text[data.length] = 0x0a;
    return this.repo.odb.hash("blob", text);
  }
  private matches(known: StatData, st: Stat): boolean {
    return this.wt.statMatches(known, st) && !this.wt.isRecent(this.ix, known);
  }

  /** The id of a directory's patterns, if the index has them as they are. */
  private staged(path: BStr): Oid | null {
    const e = this.ix.get(path + ".gitignore");
    return e && (e.upToDate || e.skipWorktree) ? e.oid : null;
  }

  /** The patterns of a directory were read. */
  readonly onRules = (path: BStr, data: Uint8Array | null): void => {
    let dir: CachedDir | undefined = this.root;
    for (let from = 0, slash; dir && (slash = path.indexOf("/", from)) >= 0; from = slash + 1) dir = dir.dirs.get(path.slice(from, slash));
    if (!dir) return;
    const oid = data && (this.staged(path) ?? this.idOf(data));
    if (dir.rules === oid) return;
    dir.rules = oid;
    this.newRules++;
    this.drop(dir);
  };

  /** Forget everything at and below a directory that is not from this run. */
  private drop(dir: CachedDir): void {
    if (!this.settled.has(dir) && !this.before.has(dir)) dir.forget();
    for (const d of dir.dirs.values()) this.drop(d);
    for (const d of this.before.get(dir)?.values() ?? []) this.drop(d);
  }

  // ---- directories

  /** Whether the contents of a directory are known. */
  knows(path: BStr, dir: CachedDir, checkOnly: boolean, ignore: Ignore): boolean {
    if (this.settled.has(dir)) return dir.valid;
    if (dir.valid && dir.checkOnly !== checkOnly) dir.forget();
    if (dir.valid && !this.told) {
      const st = this.stat(path);
      if (!st || !this.matches(dir.stat, st)) {
        this.newDirs++;
        dir.forget();
      }
    }
    if (!(dir.valid && this.told) && dir.rules !== null && this.staged(path) !== dir.rules) ignore.rulesIn(path);
    if (dir.valid) this.settle(dir);
    return dir.valid;
  }
  private settle(dir: CachedDir): void {
    this.settled.add(dir);
    this.cache.checked.add(dir);
  }
  private stat(path: BStr): Stat | null {
    return this.repo.ctx.fs.lstat(`${this.repo.workTree}/${path}`);
  }

  /** The directory is about to be read. Call the result when that is done. */
  begin(path: BStr, dir: CachedDir, checkOnly: boolean): () => void {
    const st = this.stat(path);
    this.opened++;
    dir.forget();
    this.before.set(dir, dir.dirs);
    dir.dirs = new Map();
    return () => {
      this.before.delete(dir);
      if (!st) return;
      fillStat(dir.stat, st);
      dir.valid = true;
      dir.checkOnly = checkOnly;
      this.settle(dir);
    };
  }

  child(dir: CachedDir, name: BStr): CachedDir {
    let d = dir.dirs.get(name) ?? this.before.get(dir)?.get(name);
    if (!d) {
      d = new CachedDir(name);
      this.created++;
    }
    dir.dirs.set(name, d);
    return d;
  }

  /** The whole work tree was gone through. */
  report(): void {
    this.cache.doubtful = false;
    const { trace } = this.repo.ctx;
    trace.data("read_directory", "node-creation", this.created);
    trace.data("read_directory", "gitignore-invalidation", this.newRules);
    trace.data("read_directory", "directory-invalidation", this.newDirs);
    trace.data("read_directory", "opendir", this.opened);
  }
}
