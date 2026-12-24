import { parseBool, type Config } from "../config/config.js";
import { runHook } from "../hooks.js";
import type { Repository } from "../repository.js";
import { encodeTree, MODE_TREE, modeStr, modeType, type TreeEntry } from "../objects/tree.js";
import type { Oid } from "../objects/hash.js";
import { isDir, S_IFGITLINK, S_IFMT, type Stat } from "../platform/types.js";
import { bin, ByteWriter, toHex, u32, type BStr } from "../util/bytes.js";
import { advise } from "../util/advice.js";
import { fatal, GitError } from "../util/errors.js";
import { readOrNull } from "../util/fsutil.js";
import { LockFile } from "../util/lock.js";
import type { Pathspec } from "../worktree/pathspec.js";
import { loadSparse, type SparsePatterns } from "../worktree/sparse.js";
import { makeEntry, type IndexEntry } from "./entry.js";
import { CacheTree } from "./cache-tree.js";
import { decodeMonitor, encodeMonitor, type MonitorState } from "./monitor.js";
import { checksumOf, decodeRows, encodeRows, versionFor } from "./rows.js";
import { fold, isFolded, unfold } from "./sparse-index.js";
import { joinRows, keepShared, splitRows, wantsNewShared, writeShared, type SharedRows } from "./split-index.js";
import { COLLAPSED, UntrackedCache } from "./untracked-cache.js";

export type { IndexEntry } from "./entry.js";
export { CacheTree } from "./cache-tree.js";
export { isFolded, unfold } from "./sparse-index.js";
export { makeEntry, fillStat, copyStat, sizeForIndex } from "./entry.js";

/** What a path looked like before its conflict was resolved ("REUC" extension). */
export interface ResolveUndo {
  modes: [number, number, number];
  oids: [Oid | null, Oid | null, Oid | null];
}

/** core.untrackedCache; null leaves things as they are. */
export function untrackedSetting(config: Config): boolean | null {
  const v = config.get("core.untrackedcache");
  if (v !== null) return parseBool(v);
  return config.has("core.untrackedcache") || config.bool("feature.manyfiles", false) ? true : null;
}

/** An empty cache for the work tree of a repository, suited to what `git status` shows by default. */
export function newUntrackedCache(repo: Repository, flags = repo.config.get("status.showuntrackedfiles") === "all" ? 0 : COLLAPSED): UntrackedCache {
  return new UntrackedCache([untrackedPlace(repo)], flags);
}
export const untrackedPlace = (repo: Repository): BStr => `Location ${repo.requireWorkTree()}, system ${repo.ctx.platform.facts().system}`;

export class Index {
  /** Every file. Reading this unfolds a sparse index; see `rows` for what can do without. */
  get entries(): IndexEntry[] {
    if (this.sparse) this.unfold();
    return this.list;
  }
  set entries(entries: IndexEntry[]) {
    this.list = entries;
    this.sparse = false;
  }
  /** The entries as they are, with whole directories of a sparse index in one row (`isFolded`). */
  get rows(): readonly IndexEntry[] {
    return this.list;
  }
  /** The rows, with directories left folded when a pathspec takes them as a whole or not at all. */
  rowsFor(spec: Pathspec | null): readonly IndexEntry[] {
    if (this.sparse && spec && this.list.some((e) => isFolded(e) && spec.splits(e.path.slice(0, -1)))) this.unfold();
    return this.list;
  }
  /** The rows, with every file that a pathspec selects. */
  filesFor(spec: Pathspec): readonly IndexEntry[] {
    if (this.sparse && this.list.some((e) => isFolded(e) && (spec.selects(e) || spec.mayContain(e.path.slice(0, -1))))) this.unfold();
    return this.list;
  }
  /** Give the index new rows, with folded directories among them when `sparse`. */
  setRows(rows: IndexEntry[], sparse: boolean): void {
    this.list = rows;
    this.sparse = sparse;
  }
  private list: IndexEntry[] = [];
  /** What a sparse index had in its file. Directories that were not folded there stay that way until the whole index was unfolded. */
  private asRead: readonly IndexEntry[] | null = null;
  /** 0 as long as nothing was written or read. */
  version = 0;
  /** Modification time of the file we read; entries at or after it may hide later edits. */
  timeSec = 0;
  timeNsec = 0;
  cacheTree: CacheTree | null = null;
  resolveUndo: Map<BStr, ResolveUndo> | null = null;
  /** Extensions carried through untouched, by signature. */
  readonly extra = new Map<string, Uint8Array>();
  /** Set when most rows live in a shared file; that is to be written yet while it is null. */
  split: { shared: SharedRows | null } | null = null;
  /** The shared index file this one builds on, by its checksum. */
  get sharedBase(): Oid | null {
    return this.split?.shared?.oid ?? null;
  }
  /** Something changed since it was read. */
  changed = false;
  /** Trailing checksum of the file we read. */
  checksum: Oid | null = null;
  /** Whether a file existed. */
  existed = false;
  /** Some rows may stand for whole directories. */
  sparse = false;

  constructor(
    readonly repo: Repository,
    readonly path: BStr,
  ) {}

  // ---- reading

  static read(repo: Repository, path: BStr, check = false): Index {
    const ix = new Index(repo, path);
    const { fs } = repo.ctx;
    const st = fs.stat(path);
    const data = readOrNull(fs, path);
    if (data === null) {
      if (st && isDir(st.mode)) throw fatal(`${repo.showFile(path)}: unable to map index file: No such device`);
      followSettings(ix);
      return ix;
    }
    if (st) ix.remember(st);
    ix.existed = true;
    ix.decode(data, check);
    followSettings(ix);
    return ix;
  }

  /** `check`: also compare the checksum, and refuse entries that are out of order. */
  decode(b: Uint8Array, check = false): void {
    const { algo, ctx } = this.repo;
    const raw = algo.rawsz;
    if (b.length < 12 + raw) throw fatal(`${this.repo.showFile(this.path)}: index file smaller than expected`, "INDEX_CORRUPT");
    const bad = (why: string): GitError => {
      ctx.error(why);
      return fatal("index file corrupt", "INDEX_CORRUPT");
    };
    if (u32(b, 0) !== 0x44495243) throw bad(`bad signature 0x${[...b.subarray(0, 4)].map((c) => c.toString(16).padStart(2, "0")).reverse().join("")}`);
    this.version = u32(b, 4);
    if (this.version < 2 || this.version > 4) throw bad(`bad index version ${this.version}`);
    const stored = checksumOf(b, raw);
    this.checksum = stored;
    if (check && stored !== algo.nullOid) {
      if (ctx.platform.hash(algo.name, b.subarray(0, b.length - raw)) !== stored) throw bad("bad index file sha1 signature");
    }
    const end = b.length - raw;
    const { rows, at: after } = decodeRows(b, this.version, u32(b, 8), raw, end);
    this.list = rows;
    const extensions: [string, Uint8Array][] = [];
    for (let at = after; at + 8 <= end; ) {
      const next = at + 8 + u32(b, at + 4);
      if (next > end) throw bad("index extension runs past the end");
      extensions.push([bin(b, at, at + 4), b.subarray(at + 8, next)]);
      at = next;
    }
    const link = extensions.find(([sig]) => sig === "link");
    if (link) {
      const joined = joinRows(this.repo, this.path, rows, link[1]);
      this.list = joined.rows;
      this.split = { shared: joined.shared };
    }
    if (!this.inOrder(check)) this.list.sort(byPathAndStage);
    for (const [sig, body] of extensions) if (sig !== "link") this.extension(sig, body);
    if (this.sparse) this.asRead = this.list.slice();
  }

  /** Whether the rows are sorted. Also finds out about folded directories. With `check`, bad order is an error. */
  private inOrder(check: boolean): boolean {
    let sorted = true;
    let q: IndexEntry | undefined;
    for (const e of this.list) {
      if ((e.mode & S_IFMT) === 0o040000) this.sparse = true;
      const before = q;
      q = e;
      if (!before || before.path < e.path) continue;
      if (before.path > e.path || before.stage > e.stage) sorted = false;
      if (!check) continue;
      if (before.path > e.path) throw fatal("unordered stage entries in index", "INDEX_CORRUPT");
      if (before.stage === 0) throw fatal(`multiple stage entries for merged file '${e.path}'`, "INDEX_CORRUPT");
      if (before.stage > e.stage) throw fatal(`unordered stage entries for '${e.path}'`, "INDEX_CORRUPT");
    }
    return sorted;
  }

  private extension(sig: string, body: Uint8Array): void {
    switch (sig) {
      case "TREE":
        this.cacheTree = CacheTree.decode(body, this.repo.algo.rawsz);
        return;
      case "REUC":
        this.resolveUndo = this.decodeUndo(body);
        return;
      case "UNTR":
        this.storedUntracked = { data: body.slice(), paths: this.paths() };
        return;
      case "FSMN":
        this.monitor = decodeMonitor(body, this.list);
        return;
      case "EOIE":
      case "IEOT":
        return;
      case "sdir":
        this.sparse = true;
        return;
      default:
        // Capital letters mark extensions that may be ignored.
        if (!/^[A-Z]/.test(sig)) throw fatal(`index uses ${sig} extension, which we do not understand`, "INDEX_CORRUPT");
        this.extra.set(sig, body.slice());
    }
  }

  private decodeUndo(b: Uint8Array): Map<BStr, ResolveUndo> {
    const out = new Map<BStr, ResolveUndo>();
    const raw = this.repo.algo.rawsz;
    let at = 0;
    while (at < b.length) {
      const nul = b.indexOf(0, at);
      if (nul < 0) break;
      const path = bin(b, at, nul);
      at = nul + 1;
      const u: ResolveUndo = { modes: [0, 0, 0], oids: [null, null, null] };
      for (let i = 0; i < 3; i++) {
        const e = b.indexOf(0, at);
        u.modes[i] = parseInt(bin(b, at, e), 8);
        at = e + 1;
      }
      for (let i = 0; i < 3; i++) {
        if (!u.modes[i]) continue;
        u.oids[i] = toHex(b, at, at + raw);
        at += raw;
      }
      out.set(path, u);
    }
    return out;
  }

  // ---- lookup

  /** Position of (path, stage) in `rows`, or where it would go as ~position. Unfolds a directory that hides the path. */
  private find(path: BStr, stage = 0): number {
    const at = this.search(path, stage);
    if (at >= 0 || !this.sparse) return at;
    const above = this.list[~at - 1];
    if (!above || !isFolded(above) || path === above.path || !path.startsWith(above.path)) return at;
    this.unfold();
    return this.search(path, stage);
  }
  private search(path: BStr, stage: number): number {
    const entries = this.list;
    let lo = 0;
    let hi = entries.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const e = entries[mid]!;
      if (e.path < path || (e.path === path && e.stage < stage)) lo = mid + 1;
      else hi = mid;
    }
    const e = entries[lo];
    return e && e.path === path && e.stage === stage ? lo : ~lo;
  }
  /** Merged entry for a path. */
  get(path: BStr, stage = 0): IndexEntry | null {
    const i = this.find(path, stage);
    return i < 0 ? null : this.list[i]!;
  }
  /** What `get` has for a path, but read from the tree of a folded directory instead of unfolding it. */
  peek(path: BStr, stage = 0): Pick<IndexEntry, "mode" | "oid" | "skipWorktree"> | null {
    const at = this.search(path, stage);
    if (at >= 0) return this.list[at]!;
    const above = this.list[~at - 1];
    if (stage !== 0 || !above || !isFolded(above) || !path.startsWith(above.path)) return null;
    const e = this.repo.treeEntry(above.oid, path.slice(above.path.length));
    return e && { mode: canonIndexMode(e.mode), oid: e.oid, skipWorktree: true };
  }
  /** Any entry for a path, merged or not. */
  has(path: BStr): boolean {
    const i = this.find(path);
    return i >= 0 || this.list[~i]?.path === path;
  }
  /** First row whose path is not before `path`. */
  private position(path: BStr): number {
    const i = this.find(path, 0);
    return i < 0 ? ~i : i;
  }
  /** Whether anything lies below a directory (given without a trailing slash). */
  hasDir(dir: BStr): boolean {
    const p = dir + "/";
    return this.list[this.position(p)]?.path.startsWith(p) ?? false;
  }
  /** The first row after all of a path. */
  next(path: BStr): IndexEntry | null {
    let i = this.position(path);
    while (this.list[i]?.path === path) i++;
    return this.list[i] ?? null;
  }
  /** Entries below a directory; "" is everything. */
  under(dir: BStr): IndexEntry[] {
    if (dir === "") return this.entries;
    const p = dir + "/";
    const from = this.position(p);
    let to = from;
    while (to < this.list.length && this.list[to]!.path.startsWith(p)) to++;
    const found = this.list.slice(from, to);
    if (!this.sparse || !found.some(isFolded)) return found;
    this.unfold();
    return this.under(dir);
  }
  /** The rows for a path and all below it, folded as they are. */
  rowsWithin(path: BStr): IndexEntry[] {
    const out: IndexEntry[] = [];
    let i = this.search(path, 0);
    for (i = i < 0 ? ~i : i; this.list[i]?.path === path; i++) out.push(this.list[i]!);
    i = this.search(path + "/", 0);
    for (i = i < 0 ? ~i : i; this.list[i]?.path.startsWith(path + "/"); i++) out.push(this.list[i]!);
    return out;
  }
  stages(path: BStr): [IndexEntry | null, IndexEntry | null, IndexEntry | null] {
    return [this.get(path, 1), this.get(path, 2), this.get(path, 3)];
  }
  unmerged(): boolean {
    return this.list.some((e) => e.stage !== 0);
  }

  // ---- changes

  touch(path: BStr): void {
    this.changed = true;
    this.cacheTree?.invalidate(path);
  }

  /**
   * Put an entry in place. A merged entry replaces all stages of its path, and
   * whatever stood in the way as a file or directory goes. Returns false when
   * `replace` is off and something was in the way.
   */
  add(e: IndexEntry, opts: { replace?: boolean; keepUndo?: boolean } = {}): boolean {
    const replace = opts.replace ?? true;
    let i = this.find(e.path, e.stage);
    if (i >= 0) {
      if (this.split) e.shared = this.list[i]!.shared;
      this.list[i] = e;
      this.touch(e.path);
      return true;
    }
    i = ~i;
    if (e.stage === 0) {
      let n = 0;
      while (this.list[i + n]?.path === e.path) n++;
      if (n > 0) {
        if (!opts.keepUndo) this.recordUndo(e.path);
        this.list.splice(i, n);
      }
    }
    if (!this.clearWay(e, replace)) return false;
    i = this.find(e.path, e.stage);
    this.list.splice(~i, 0, e);
    this.touch(e.path);
    return true;
  }

  /** `add` for many merged entries at once. */
  addMany(list: IndexEntry[]): void {
    if (list.length < 64) {
      for (const e of list) this.add(e);
      return;
    }
    const fresh = new Map(list.map((e) => [e.path, e]));
    for (const e of fresh.values()) {
      this.clearWay(e, true);
      const was = this.get(e.path);
      if (was === null && this.has(e.path)) this.recordUndo(e.path);
      if (this.split) e.shared = was?.shared;
      this.touch(e.path);
    }
    this.list = this.list.filter((e) => !fresh.has(e.path)).concat([...fresh.values()]);
    this.list.sort(byPathAndStage);
  }

  /** Remove a file where `e` needs a directory, or a directory where it needs a file. */
  private clearWay(e: IndexEntry, replace: boolean): boolean {
    for (let s = e.path.indexOf("/"); s > 0; s = e.path.indexOf("/", s + 1)) {
      const up = e.path.slice(0, s);
      let i = this.position(up);
      while (this.list[i]?.path === up) {
        if (this.list[i]!.stage === e.stage) {
          if (!replace) return false;
          this.touch(up);
          this.list.splice(i, 1);
        } else i++;
      }
    }
    const p = e.path + "/";
    const from = this.position(p);
    let k = from;
    while (this.list[k]?.path.startsWith(p)) {
      if (this.list[k]!.stage === e.stage) {
        if (!replace) return false;
        this.touch(this.list[k]!.path);
        this.list.splice(k, 1);
      } else k++;
    }
    return true;
  }

  /** Drop every stage of a path. True when something was there. */
  remove(path: BStr, opts: { keepUndo?: boolean } = {}): boolean {
    const i = this.position(path);
    let n = 0;
    while (this.list[i + n]?.path === path) n++;
    if (n === 0) return false;
    if (!opts.keepUndo) this.recordUndo(path);
    this.list.splice(i, n);
    this.touch(path);
    return true;
  }

  /** `remove` for many paths at once. */
  removeMany(paths: readonly BStr[]): void {
    if (paths.length < 64) {
      for (const p of paths) this.remove(p);
      return;
    }
    const gone = new Set(paths);
    for (const p of gone) {
      this.recordUndo(p);
      this.touch(p);
    }
    this.list = this.list.filter((e) => !gone.has(e.path));
  }

  /** Remember the stages of a path that is about to be resolved. */
  recordUndo(path: BStr): void {
    const st = this.stages(path);
    if (!st.some((x) => x)) return;
    (this.resolveUndo ??= new Map()).set(path, {
      modes: [st[0]?.mode ?? 0, st[1]?.mode ?? 0, st[2]?.mode ?? 0],
      oids: [st[0]?.oid ?? null, st[1]?.oid ?? null, st[2]?.oid ?? null],
    });
    this.changed = true;
  }
  /** Bring back the stages a path had before it was resolved. False when they are not known. */
  unresolve(path: BStr): boolean {
    const u = this.resolveUndo?.get(path);
    if (!u) return false;
    this.remove(path, { keepUndo: true });
    for (const i of [0, 1, 2]) if (u.modes[i]) this.add(makeEntry(path, u.modes[i]!, u.oids[i]!, i + 1), { keepUndo: true });
    this.resolveUndo!.delete(path);
    this.changed = true;
    return true;
  }
  clearUndo(): void {
    if (this.resolveUndo) this.changed = true;
    this.resolveUndo = null;
  }

  /** Swap in a whole new list, sorted here. */
  replaceAll(entries: IndexEntry[]): void {
    entries.sort(byPathAndStage);
    this.setRows(entries, entries.some(isFolded));
    this.changed = true;
    this.cacheTree = null;
  }

  /** Set while a file system monitor tells what changed. */
  monitor: MonitorState | null = null;
  /** Asks the monitor. This waits until the state of a file matters. */
  pendingMonitor: (() => void) | null = null;
  askMonitor(): void {
    const ask = this.pendingMonitor;
    if (!ask) return;
    this.pendingMonitor = null;
    ask();
  }

  // ---- untracked files

  /** The untracked cache as it was read, and the paths that were tracked then. */
  private storedUntracked: { data: Uint8Array; paths: BStr[] } | null = null;
  private untrackedCache: { cache: UntrackedCache; paths: BStr[] } | null = null;

  /** What is known about untracked files, in line with the entries as they are now. */
  get untracked(): UntrackedCache | null {
    const s = this.storedUntracked;
    if (s) {
      const cache = UntrackedCache.decode(s.data, this.repo.algo);
      this.untrackedCache = cache && { cache, paths: s.paths };
      this.storedUntracked = null;
    }
    const u = this.untrackedCache;
    if (!u) return null;
    const entries = this.list;
    let changed = false;
    const forget = (path: BStr): void => {
      u.cache.forget(path);
      changed = true;
    };
    let i = 0;
    for (const then of u.paths) {
      for (; i < entries.length && entries[i]!.path < then; i++) forget(entries[i]!.path);
      if (entries[i]?.path !== then) forget(then);
      else while (entries[i]?.path === then) i++;
    }
    for (; i < entries.length; i++) forget(entries[i]!.path);
    if (changed) u.paths = this.paths();
    return u.cache;
  }
  set untracked(cache: UntrackedCache | null) {
    this.storedUntracked = null;
    this.untrackedCache = cache && { cache, paths: this.paths() };
  }
  get hasUntracked(): boolean {
    return this.storedUntracked !== null || this.untrackedCache !== null;
  }
  /** Whether there is a cache that was made for this work tree. */
  get hasOwnUntracked(): boolean {
    const place = untrackedPlace(this.repo);
    const s = this.storedUntracked;
    return s ? UntrackedCache.fits(s.data, this.repo.algo, place) : (this.untrackedCache?.cache.places.includes(place) ?? false);
  }
  private paths(): BStr[] {
    return this.list.map((e) => e.path);
  }
  private encodeUntracked(): Uint8Array | null {
    const { storedUntracked: s, list: entries } = this;
    if (s && s.paths.length === entries.length && s.paths.every((p, i) => entries[i]!.path === p)) return s.data;
    return this.untracked?.encode(this.repo.algo.rawsz) ?? null;
  }

  clone(): Index {
    const c = new Index(this.repo, this.path);
    c.setRows(this.list.map((e) => ({ ...e })), this.sparse);
    c.asRead = this.asRead;
    c.version = this.version;
    c.timeSec = this.timeSec;
    c.timeNsec = this.timeNsec;
    c.resolveUndo = this.resolveUndo ? new Map(this.resolveUndo) : null;
    c.existed = this.existed;
    c.changed = this.changed;
    c.split = this.split && { ...this.split };
    for (const [k, v] of this.extra) c.extra.set(k, v);
    this.askMonitor();
    c.monitor = this.monitor && { ...this.monitor };
    const data = this.encodeUntracked();
    if (data) c.storedUntracked = { data, paths: this.paths() };
    return c;
  }

  // ---- whole directories in one row

  private unfolded = false;
  /** Put the files of folded directories back. */
  unfold(): void {
    if (!this.sparse) return;
    const { repo } = this;
    this.sparse = false;
    this.asRead = null;
    if (!this.list.some(isFolded)) return;
    this.unfolded = true;
    this.askMonitor();
    // The files are no news for the untracked cache.
    const known = this.hasUntracked ? this.untracked : null;
    repo.ctx.trace.region("index", "ensure_full_index", () => {
      this.list = unfold(this.list, this.cacheTree, (oid) => repo.tree(oid));
    });
    if (known) this.untracked = known;
    if (repo.sparseHintGiven) return;
    repo.sparseHintGiven = true;
    advise(repo.ctx, repo.config, "sparseIndexExpanded", UNFOLDED);
  }

  /** Fold all that can be folded when this is written. */
  foldAnew(): void {
    this.asRead = null;
  }
  /** Put files back only for directories that are wanted now, at least in part. */
  unfoldWanted(patterns: SparsePatterns): void {
    this.unfoldBut((dir) => patterns.dir(dir) === "none");
  }
  /** Put the files right below certain directories back. */
  unfoldOnly(dirs: ReadonlySet<BStr>): void {
    this.unfoldBut((dir) => !dirs.has(dir));
  }
  private unfoldBut(keep: (dir: BStr) => boolean): void {
    if (!this.sparse) return;
    const known = this.hasUntracked ? this.untracked : null;
    this.list = unfold(this.list, this.cacheTree, (oid) => this.repo.tree(oid), keep);
    if (known) this.untracked = known;
  }
  /** Directories that a sparse index has in one row, or would have. */
  foldable(patterns: SparsePatterns): BStr[] {
    if (!patterns.cone || patterns.full || this.unmerged()) return [];
    return fold(this.list, { wanted: (dir) => patterns.dir(dir), tree: () => "" }).rows.filter(isFolded).map((e) => e.path.slice(0, -1));
  }

  /** Patterns that decide about folding, when they are not the stored ones. */
  patterns: SparsePatterns | null = null;
  /** The rows for a sparse index, if index.sparse wants one and it can be done. */
  private fold(): { rows: IndexEntry[]; cache: CacheTree | null } | null {
    const { repo } = this;
    if (!wantsFolding(repo) || this.split || this.unmerged()) return null;
    const patterns = this.patterns ?? loadSparse(repo, true);
    if (!patterns?.cone || patterns.full) return null;
    const open = this.sparse && this.asRead ? openDirs(this.asRead, patterns) : null;
    const make = (): { rows: IndexEntry[]; cache: CacheTree | null } => {
      const cache = (this.cacheTree ??= new CacheTree());
      const { rows, dirs } = fold(this.list, {
        wanted: (dir) => (open?.has(dir) ? "some" : patterns.dir(dir)),
        tree: (dir, from) => {
          const node = cache.at(dir, true)!;
          this.buildTree(from, dir + "/", node, { missingOk: true });
          return node.count > 0 ? node.oid : null;
        },
      });
      if (!dirs.length) return { rows, cache };
      const copy = cache.clone();
      for (const d of dirs) {
        const node = new CacheTree();
        node.oid = copy.at(d.dir)!.oid;
        node.count = 1;
        copy.graft(d.dir, node, d.rows);
      }
      return { rows, cache: copy };
    };
    return this.sparse ? make() : repo.ctx.trace.region("index", "convert_to_sparse", make);
  }
  /** Whether this is written as a sparse index, even if there is nothing to fold. */
  get foldsRows(): boolean {
    if (!wantsFolding(this.repo) || !(this.patterns ?? loadSparse(this.repo, true))?.cone) return false;
    return this.list.some(isFolded) || !(this.unfolded || this.split || this.unmerged());
  }
  /** What `rows` would be in the index file. */
  foldRows(): void {
    const folded = this.fold();
    if (!folded) return;
    this.setRows(folded.rows, true);
    this.cacheTree = folded.cache;
  }

  // ---- trees

  /** Say why no trees can be made of this index. */
  private refuse(reasons: readonly string[]): void {
    if (!reasons.length) return;
    for (const s of reasons.slice(0, 10)) this.repo.ctx.err(s + "\n");
    if (reasons.length > 10) this.repo.ctx.err("...\n");
    throw new GitError("INDEX_CONFLICT", "error building trees");
  }
  /** Files with the name of a directory, which only broken programs write. */
  private doubles(): string[] {
    const out: string[] = [];
    let last: BStr = "";
    this.list.forEach((e, i) => {
      const slash = e.path.lastIndexOf("/");
      if (slash < 0) return;
      const dir = e.path.slice(0, slash);
      if (dir === last) return;
      last = dir;
      for (let s = slash; s > 0; s = e.path.lastIndexOf("/", s - 1)) {
        const file = this.search(e.path.slice(0, s), 0);
        if (file >= 0 && file < i) out.push(`You have both ${e.path.slice(0, s)} and ${e.path}`);
      }
    });
    return out;
  }

  /** Store the trees this index describes. Throws when entries are unmerged or objects are missing. */
  writeTree(opts: { missingOk?: boolean; prefix?: BStr; dryRun?: boolean } = {}): Oid {
    const { repo } = this;
    this.refuse(this.list.filter((e) => e.stage !== 0).map((e) => `${e.path}: unmerged (${e.oid})`));
    this.refuse(this.doubles());
    const root = (this.cacheTree ??= new CacheTree());
    const before = root.count;
    if (repo.partial && !opts.missingOk) repo.prefetch(this.unsettled(0, "", root));
    {
      using made = repo.odb.group();
      try {
        this.buildTree(0, "", root, opts);
      } finally {
        // Trees that could be made stay, as in git.
        made.finish();
      }
    }
    if (before !== root.count) this.cacheChanged = true;
    const top = root.oid!;
    if (!opts.prefix) return top;
    const e = this.repo.treeEntry(top, opts.prefix.replace(/\/+$/, ""));
    if (!e || modeType(e.mode) !== "tree") throw fatal(`git-write-tree: prefix ${opts.prefix} not found`);
    return e.oid;
  }
  /** Remember the trees that exist already for what is in the index, for others to compare with. */
  recallTrees(): void {
    if (this.unmerged() || this.list.some((e) => e.oid === this.repo.algo.nullOid)) return;
    this.buildTree(0, "", (this.cacheTree ??= new CacheTree()), { missingOk: true, dryRun: true, known: true });
  }
  /** Files in directories whose tree is not known. */
  private *unsettled(from: number, prefix: BStr, node: CacheTree | undefined): Generator<Oid, number> {
    const { list: rows } = this;
    if (node && node.count >= 0 && node.oid) return from + node.count;
    let i = from;
    while (rows[i]?.path.startsWith(prefix)) {
      const { path, oid, mode } = rows[i]!;
      const slash = path.indexOf("/", prefix.length);
      if (slash < 0 || slash === path.length - 1) {
        if (slash < 0 && (mode & S_IFMT) !== S_IFGITLINK) yield oid;
        i++;
      } else i = yield* this.unsettled(i, path.slice(0, slash + 1), node?.children.get(path.slice(prefix.length, slash)));
    }
    return i;
  }
  /** Trees for the rows from `from` on that start with `prefix`. Returns the first row after them. */
  private buildTree(from: number, prefix: BStr, node: CacheTree, opts: { missingOk?: boolean; dryRun?: boolean; known?: boolean }): number {
    const { repo, list: rows } = this;
    if (node.count >= 0 && node.oid && (opts.dryRun || repo.odb.has(node.oid, true))) return from + node.count;
    const list: TreeEntry[] = [];
    let i = from;
    const live = new Set<BStr>();
    let missing: IndexEntry | null = null;
    while (i < rows.length) {
      const e = rows[i]!;
      if (!e.path.startsWith(prefix)) break;
      const slash = e.path.indexOf("/", prefix.length);
      if (slash >= 0) {
        const name = e.path.slice(prefix.length, slash);
        let sub = node.children.get(name);
        if (!sub) node.children.set(name, (sub = new CacheTree()));
        live.add(name);
        if (slash === e.path.length - 1) {
          sub.children.clear();
          sub.oid = e.oid;
          sub.count = 1;
          i++;
        } else i = this.buildTree(i, e.path.slice(0, slash + 1), sub, opts);
        // A directory holding only intent-to-add files has no tree yet.
        if (sub.oid !== repo.algo.emptyTree) list.push({ mode: MODE_TREE, name, oid: sub.oid! });
        continue;
      }
      i++;
      if (e.intentToAdd) continue;
      const none = e.oid === repo.algo.nullOid && !(opts.missingOk && opts.dryRun);
      if (none || (!opts.missingOk && (e.mode & S_IFMT) !== S_IFGITLINK && !repo.odb.has(e.oid))) missing ??= e;
      list.push({ mode: e.mode, name: e.path.slice(prefix.length), oid: e.oid });
    }
    // Told after the directories in here have their trees.
    if (missing) throw new GitError("OBJECT_NOT_FOUND", `invalid object ${modeStr(missing.mode)} ${missing.oid} for '${missing.path}'`);
    for (const k of [...node.children.keys()]) if (!live.has(k)) node.children.delete(k);
    const data = encodeTree(list);
    node.oid = opts.dryRun ? repo.odb.hash("tree", data) : repo.odb.write("tree", data);
    const pending = rows.slice(from, i).some((e) => e.intentToAdd || e.oid === repo.algo.nullOid);
    const usable = !pending && (!opts.known || ([...node.children.values()].every((c) => c.count >= 0) && repo.odb.has(node.oid, true)));
    node.count = usable ? i - from : -1;
    return i;
  }
  /** Only the remembered tree ids changed, which is worth saving but not required. */
  cacheChanged = false;

  /** Load a tree's files, merged, without touching the work tree. */
  static fromTree(repo: Repository, tree: Oid, path = repo.indexPath, prefix: BStr = ""): Index {
    const ix = new Index(repo, path);
    const walk = (t: Oid, p: BStr): void => {
      for (const e of repo.tree(t)) {
        if (modeType(e.mode) === "tree") walk(e.oid, `${p}${e.name}/`);
        else ix.list.push(makeEntry(p + e.name, canonIndexMode(e.mode), e.oid));
      }
    };
    walk(tree, prefix);
    ix.list.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    ix.changed = true;
    return ix;
  }

  // ---- writing

  private encode(): Uint8Array {
    const { algo, ctx } = this.repo;
    const raw = algo.rawsz;
    const folded = this.fold();
    const rows = folded?.rows ?? this.list;
    const cacheTree = folded ? folded.cache : this.cacheTree;
    const shared = this.split?.shared;
    const part = shared ? splitRows(this.repo, rows, shared) : null;
    const own = part?.own ?? rows;
    this.version = versionFor(this.version, own);
    const w = new ByteWriter(own.length * 96 + 1024);
    encodeRows(w, own, this.version);
    const ext = (sig: string, body: Uint8Array): void => void w.str(sig).u32(body.length).bytes(body);
    if (part) ext("link", part.link);
    if (cacheTree) ext("TREE", cacheTree.encode());
    if (this.resolveUndo?.size) ext("REUC", this.encodeUndo());
    const untracked = this.encodeUntracked();
    if (untracked) ext("UNTR", untracked);
    if (this.monitor) ext("FSMN", encodeMonitor(this.monitor.token, rows));
    for (const [k, v] of this.extra) ext(k, v);
    if (rows.some(isFolded)) ext("sdir", new Uint8Array(0));
    const skip = this.repo.config.bool("index.skiphash", this.repo.config.bool("feature.manyfiles", false));
    const body = w.view();
    if (skip) w.bytes(new Uint8Array(raw));
    else w.hex(ctx.platform.hash(algo.name, body));
    return w.done();
  }

  private encodeUndo(): Uint8Array {
    const w = new ByteWriter();
    for (const [path, u] of [...this.resolveUndo!].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      w.str(path + "\0");
      for (const m of u.modes) w.str(m.toString(8) + "\0");
      for (let i = 0; i < 3; i++) if (u.modes[i]) w.hex(u.oids[i]!);
    }
    return w.done();
  }

  lock(timeoutMs = 0): LockFile {
    return LockFile.take(this.repo.ctx, this.path, { timeoutMs });
  }

  /** Write entries without a proper object too, with no more than a warning. */
  allowNull = false;
  /** Hook run before entries are written, e.g. to mark racy entries. Installed by the work-tree layer. */
  beforeWrite: ((ix: Index) => void) | null = null;

  /** Fill a lock file without committing it, for hooks and editors that look at the coming index. */
  draftTo(lock: LockFile): void {
    this.fill(lock);
    lock.closeFile();
    this.announce();
  }
  private fill(lock: LockFile, failure?: BStr): void {
    this.refuseNull(failure);
    if (this.repo.ctx.envBool("GIT_TEST_CHECK_CACHE_TREE", false) && !this.treesFit()) throw new GitError("INVALID_ARGUMENT", failure ?? "unable to write new index file");
    this.version ||= firstVersion(this.repo);
    this.share();
    this.beforeWrite?.(this);
    lock.write(this.encode());
    this.repo.adjustShared(lock.lockPath, false);
    if (this.repo.fsyncs("index")) lock.sync();
  }

  /** False after a complaint when the remembered trees have more files than the index: one of them has several entries of the same name. */
  treesFit(): boolean {
    if (!this.cacheTree || this.cacheTree.count <= this.list.length) return true;
    this.repo.ctx.error("corrupted cache-tree has entries not present in index");
    return false;
  }

  /** Take care of the shared file of a split index. */
  private share(): void {
    const { split, repo } = this;
    if (!split) return;
    if (split.shared && !wantsNewShared(repo, this.list)) {
      keepShared(repo, this.path, split.shared);
      return;
    }
    split.shared = writeShared(repo, this.list, this.version);
    if (split.shared) this.list.forEach((e, i) => (e.shared = i));
    else this.split = null;
  }
  /** Entries without a proper object would come back to haunt the user in a commit. */
  private refuseNull(failure = "unable to write new index file"): void {
    const { ctx, algo } = this.repo;
    const bad = this.list.find((e) => e.oid === algo.nullOid);
    if (!bad) return;
    const why = `cache entry has null sha1: ${bad.path}`;
    if (!this.allowNull && !ctx.envBool("GIT_ALLOW_NULL_SHA1", false)) throw new GitError("INVALID_ARGUMENT", failure, { detail: why });
    ctx.warning(why);
    this.cacheTree = null;
  }
  /** Write through a lock that the caller holds, to `path` when it is not the index's own. `failure` is what to say when it is refused. */
  writeTo(lock: LockFile, { path = this.path, failure }: { path?: BStr; failure?: BStr } = {}): void {
    this.fill(lock, failure);
    lock.commit(path);
    const st = this.repo.ctx.fs.stat(path);
    if (st) this.remember(st);
    this.changed = false;
    this.cacheChanged = false;
    this.existed = true;
    this.announce();
  }
  private announce(): void {
    runHook(this.repo, "post-index-change", [this.workTreeUpdated ? "1" : "0", this.skipWorktreeUpdated ? "1" : "0"]);
    this.workTreeUpdated = false;
    this.skipWorktreeUpdated = false;
  }
  workTreeUpdated = false;
  skipWorktreeUpdated = false;

  private ino = 0;
  private size = 0;
  private remember(st: Stat): void {
    this.timeSec = st.mtimeSec;
    this.timeNsec = st.mtimeNsec;
    this.ino = st.ino;
    this.size = st.size;
  }
  private replaced(): boolean {
    const st = this.repo.ctx.fs.stat(this.path);
    if (!st) return this.existed;
    return st.mtimeSec !== this.timeSec || st.mtimeNsec !== this.timeNsec || st.ino !== this.ino || st.size !== this.size;
  }

  /**
   * Save what was learned while reading, if the index can be locked and nobody changed it since.
   * The user may not want this to happen, but some commands do it `always`.
   */
  tryWrite(always = false): void {
    if (!always && !this.repo.ctx.envBool("GIT_OPTIONAL_LOCKS", true)) return;
    let l: LockFile;
    try {
      l = this.lock();
    } catch {
      return;
    }
    try {
      if (!this.replaced()) this.writeTo(l);
    } catch {
      // It was only an optimization.
    } finally {
      l.rollback();
    }
  }

  /** Lock, write and commit in one step. */
  write(): void {
    const l = this.lock();
    try {
      this.writeTo(l);
    } finally {
      l.rollback();
    }
  }
}

export const wantsFolding = (repo: Repository): boolean =>
  repo.config.bool("index.sparse", false) && repo.config.bool("core.sparsecheckout", false) && repo.config.bool("core.sparsecheckoutcone", false);

const UNFOLDED = `The sparse index is expanding to a full index, a slow operation.
Your working directory likely has contents that are outside of
your sparse-checkout patterns. Use 'git sparse-checkout list' to
see your sparse-checkout definition and compare it to your working
directory contents. Cleaning up any merge conflicts or staged
changes before running 'git sparse-checkout clean' or 'git
sparse-checkout reapply' may assist in this cleanup.`;

/** Directories that are not wanted but have files in the index. */
function openDirs(rows: readonly IndexEntry[], patterns: SparsePatterns): Set<BStr> {
  const open = new Set<BStr>();
  let last = "";
  for (const e of rows) {
    if (isFolded(e)) continue;
    let dir = e.path.slice(0, Math.max(0, e.path.lastIndexOf("/")));
    if (dir === last) continue;
    last = dir;
    for (; dir !== "" && !open.has(dir) && patterns.dir(dir) === "none"; dir = dir.slice(0, Math.max(0, dir.lastIndexOf("/")))) open.add(dir);
  }
  return open;
}

/** The format an index begins with. */
function firstVersion({ ctx, config }: Repository): number {
  const settled = (from: string, n: number | undefined): number => {
    if (n !== undefined && n >= 2 && n <= 4) return n;
    ctx.report("warning: ", `${from} set, but the value is invalid.\nUsing version 3`);
    return 3;
  };
  const env = ctx.env["GIT_INDEX_VERSION"];
  if (env !== undefined) return settled("GIT_INDEX_VERSION", /^\s*\d+$/.test(env) ? Number(env) : undefined);
  const n = config.int("index.version", -1);
  if (n >= 0) return settled("index.version", n);
  return config.bool("feature.manyfiles", false) ? 4 : 3;
}

/** Bring an index that was just read in line with core.untrackedCache and core.splitIndex. */
function followSettings(ix: Index): void {
  const { repo } = ix;
  const untracked = untrackedSetting(repo.config);
  // One that belongs to another place starts over: the repository was moved or copied.
  const right = untracked ? repo.workTree === null || ix.hasOwnUntracked : untracked === null || !ix.hasUntracked;
  if (!right) {
    ix.untracked = untracked ? newUntrackedCache(repo) : null;
    if (ix.existed) ix.cacheChanged = true;
  }
  const split = splitSetting(repo);
  if (split === null || split === (ix.split !== null)) return;
  if (split && ix.sparse) throw fatal("cannot use split index with a sparse index");
  ix.split = split ? { shared: null } : null;
  if (ix.existed) ix.cacheChanged = true;
}

/** core.splitIndex; null leaves things as they are. */
export function splitSetting({ config, ctx }: Repository): boolean | null {
  if (ctx.envBool("GIT_TEST_SPLIT_INDEX", false)) return true;
  return config.has("core.splitindex") ? config.bool("core.splitindex") : null;
}

const byPathAndStage = (a: IndexEntry, b: IndexEntry): number => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.stage - b.stage);

export function canonIndexMode(mode: number): number {
  switch (mode & S_IFMT) {
    case 0o100000: return mode & 0o100 ? 0o100755 : 0o100644;
    case 0o120000: return 0o120000;
    case 0o040000: return 0o040000;
    default: return S_IFGITLINK;
  }
}
