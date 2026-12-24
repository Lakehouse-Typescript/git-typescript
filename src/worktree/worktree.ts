import type { Repository } from "../repository.js";
import type { StatData } from "../index/entry.js";
import { fillStat, makeEntry, sizeForIndex, type Index, type IndexEntry } from "../index/index.js";
import { isDir, S_IFDIR, S_IFGITLINK, S_IFLNK, S_IFMT, S_IFREG, type Stat } from "../platform/types.js";
import type { Oid } from "../objects/hash.js";
import { pourObject } from "../objects/pour.js";
import { MODE_EXEC, MODE_FILE, MODE_GITLINK, MODE_LINK, MODE_TREE } from "../objects/tree.js";
import { openSource } from "../packs/big-files.js";
import { unbin, type BStr } from "../util/bytes.js";
import { fatal, GitError, isErrno, strerror } from "../util/errors.js";
import { mkdirs, removeTree } from "../util/fsutil.js";
import { dirname, isAbs } from "../util/paths.js";
import { Attributes, lazyIndex, type AttrDirection, type AttributeIndex } from "./attributes.js";
import { Converter, isCrlfText, type SmudgeMeta } from "./convert.js";
import type { LateFiles } from "./late.js";
import { followsAlong, moveSubmodule } from "../submodule/move.js";
import { checkedOutCommit, isPopulated, openSubmodule, refuseSymlinks } from "../submodule/repo.js";

export interface CheckoutOptions {
  /** Overwrite what is there. */
  force?: boolean;
  /** Store the stat data of what was written in the entry; by default only without a prefix. */
  refreshStat?: boolean;
  meta?: SmudgeMeta;
  /** Write this instead of the blob. */
  content?: Uint8Array;
  /** Put before every path, which stay relative to the work tree unless this is absolute. */
  prefix?: BStr;
  /** Leave files alone that did not change since they were entered here. */
  index?: Index;
  /** Do not create files that are missing. */
  onlyExisting?: boolean;
  quiet?: boolean;
  /** Filters may promise the content for later. */
  late?: LateFiles;
  /** Offered every file whose place is cleared; true when somebody else will write it. */
  handOver?: (e: IndexEntry, abs: BStr) => boolean;
}

/** What `refresh` could not make clean. */
export interface Refreshed {
  modified: BStr[];
  missing: BStr[];
  unmerged: BStr[];
  /** Those of `modified` that are another kind of file now. */
  typed: BStr[];
}

const permissions = (mode: number): number => (mode & 0o100 ? 0o777 : 0o666);

/** The files side of a repository: comparing, hashing and writing them. */
export class WorkTree {
  readonly root: BStr;
  private readonly trustMode: boolean;
  private readonly trustCtime: boolean;
  private readonly checkMinimal: boolean;
  private readonly nanoseconds: boolean;
  private readonly symlinks: boolean;
  private readonly converters = new Map<AttrDirection, Converter>();

  /** Take the files of submodules along (--recurse-submodules). */
  recurse = false;
  /** Path of this repository in the superproject that is moving, with a trailing slash. */
  superPrefix: BStr = "";
  /** Where files being written take their attributes from first; "checkout" while moving to another tree. */
  writing: AttrDirection = "checkin";

  constructor(
    readonly repo: Repository,
    private indexSource?: () => AttributeIndex | null,
  ) {
    this.root = repo.requireWorkTree();
    const c = repo.config;
    this.trustMode = c.bool("core.filemode", true);
    this.trustCtime = c.bool("core.trustctime", true);
    this.checkMinimal = c.get("core.checkstat")?.toLowerCase() === "minimal";
    this.nanoseconds = c.bool("core.usenanosec", false);
    this.symlinks = c.bool("core.symlinks", true);
  }

  converter(direction: AttrDirection = "checkin"): Converter {
    let c = this.converters.get(direction);
    if (!c) {
      const a = this.indexSource ? new Attributes(this.repo, direction, this.indexSource) : new Attributes(this.repo, direction);
      this.converters.set(direction, (c = new Converter(this.repo, a)));
    }
    return c;
  }
  /** The converter for files being written. */
  writeConverter(): Converter {
    return this.converter(this.writing);
  }
  /** Take .gitattributes files that are not in the work tree from this index. */
  useIndex(ix: AttributeIndex): void {
    this.indexSource = () => ix;
    this.resetAttributes();
  }
  /** Forget cached .gitattributes, after they may have changed. */
  resetAttributes(): void {
    this.converters.clear();
  }

  abs(path: BStr): BStr {
    return this.root === "/" ? "/" + path : `${this.root}/${path}`;
  }

  private lastLinkFree = "";
  /** Whether a parent of `path` is a symlink or a file, so that `path` is not really there. */
  behindSymlink(path: BStr): boolean {
    const dir = path.slice(0, path.lastIndexOf("/") + 1);
    if (dir === "" || dir === this.lastLinkFree || this.lastLinkFree.startsWith(dir)) return false;
    for (let s = dir.indexOf("/"); s >= 0; s = dir.indexOf("/", s + 1)) {
      const up = dir.slice(0, s + 1);
      if (this.lastLinkFree.startsWith(up)) continue;
      const st = this.repo.ctx.fs.lstat(this.abs(dir.slice(0, s)));
      if (!st || !isDir(st.mode)) return st !== null;
    }
    this.lastLinkFree = dir;
    return false;
  }
  /** Whether one of the directories above `path` is a symbolic link; `behindSymlink` is also true for a file there. */
  beyondLink(path: BStr): boolean {
    if (!this.behindSymlink(path)) return false;
    for (let s = path.indexOf("/"); s >= 0; s = path.indexOf("/", s + 1)) {
      const st = this.repo.ctx.fs.lstat(this.abs(path.slice(0, s)));
      if (st && (st.mode & S_IFMT) === S_IFLNK) return true;
    }
    return false;
  }
  /** Whether `path` is a directory reached through directories only. */
  isRealDir(path: BStr): boolean {
    return !this.behindSymlink(path + "/x");
  }
  /** Names in a directory (with trailing slash) that differ from one only in case. */
  namesLike(dir: BStr, name: BStr): BStr[] {
    const want = name.toLowerCase();
    return this.repo.ctx.fs.readdir(this.abs(dir)).map((e) => e.name).filter((n) => n.toLowerCase() === want);
  }
  forgetDirs(): void {
    this.lastLinkFree = "";
  }

  /** Whether a file is known to be as entered, so that there is no need to look at it. */
  isKnown(ix: Index, e: IndexEntry): boolean {
    ix.askMonitor();
    return !!e.upToDate && e.stage === 0 && !e.intentToAdd && (e.mode & S_IFMT) !== S_IFGITLINK;
  }

  /** `denied` is told when we may not look at the file; without it that is an error. */
  lstat(path: BStr, denied?: (why: string) => void): Stat | null {
    try {
      if (path.includes("/") && this.behindSymlink(path)) return null;
      return this.repo.ctx.fs.lstat(this.abs(path));
    } catch (e) {
      if (!denied || !isErrno(e, "EACCES")) throw e;
      denied(strerror(e));
      return null;
    }
  }

  /** Mode git would record for a file, trusting the old entry where the file system cannot tell. */
  modeFor(st: Stat, old?: IndexEntry | null): number {
    const t = st.mode & S_IFMT;
    if (t === S_IFREG) {
      if (!this.symlinks && old && (old.mode & S_IFMT) === S_IFLNK) return MODE_LINK;
      if (!this.trustMode) return old && (old.mode & S_IFMT) === S_IFREG ? old.mode : MODE_FILE;
      return st.mode & 0o100 ? MODE_EXEC : MODE_FILE;
    }
    if (t === S_IFLNK) return MODE_LINK;
    if (t === S_IFDIR) return MODE_GITLINK;
    return MODE_FILE;
  }

  /** Commit checked out in a nested repository, or null when there is none. */
  gitlinkHead(path: BStr): Oid | null {
    return checkedOutCommit(this.repo, path);
  }
  /** The commit to record for a repository; fails when there is none or it does not fit. */
  addableHead(path: BStr, shown = path): Oid {
    const h = this.gitlinkHead(path);
    if (h === null) throw new GitError("REVISION_NOT_FOUND", `'${shown}' does not have a commit checked out`);
    if (h.length !== this.repo.algo.nullOid.length) throw new GitError("REVISION_NOT_FOUND", "cannot add a submodule of a different hash algorithm");
    return h;
  }
  /** Repository at a submodule path, when it is populated. */
  nested(path: BStr): Repository | null {
    return openSubmodule(this.repo, path);
  }

  // ---- comparing with the index

  /** Whether the stat data recorded in an entry still fits. */
  statMatches(e: StatData, st: Stat): boolean {
    if (e.mtimeSec !== st.mtimeSec % 0x100000000) return false;
    if (e.size !== sizeForIndex(st.size)) return false;
    if (this.checkMinimal) return true;
    if (this.nanoseconds && (e.mtimeNsec !== st.mtimeNsec || (this.trustCtime && e.ctimeNsec !== st.ctimeNsec))) return false;
    if (this.trustCtime && e.ctimeSec !== st.ctimeSec % 0x100000000) return false;
    return e.uid === st.uid % 0x100000000 && e.gid === st.gid % 0x100000000 && e.ino === st.ino % 0x100000000;
  }

  /** The entry was written so close to the index that a later edit could go unnoticed. */
  isRacy(ix: Index, e: IndexEntry): boolean {
    return (e.mode & S_IFMT) !== S_IFGITLINK && this.isRecent(ix, e);
  }
  isRecent(ix: Index, e: StatData): boolean {
    if (ix.timeSec === 0) return false;
    return ix.timeSec < e.mtimeSec || (ix.timeSec === e.mtimeSec && (!this.nanoseconds || ix.timeNsec <= e.mtimeNsec));
  }

  typeChanged(e: IndexEntry, st: Stat): boolean {
    const want = e.mode & S_IFMT;
    const have = st.mode & S_IFMT;
    if (want === S_IFGITLINK) return have !== S_IFDIR;
    if (want === S_IFLNK && !this.symlinks) return have !== S_IFREG && have !== S_IFLNK;
    return want !== have;
  }
  modeChanged(e: IndexEntry, st: Stat): boolean {
    return (e.mode & S_IFMT) === S_IFREG && this.trustMode && ((e.mode ^ st.mode) & 0o100) !== 0;
  }

  /** Compare the bytes, after conversion, with what the entry names. */
  contentMatches(e: IndexEntry, st: Stat): boolean {
    if ((e.mode & S_IFMT) === S_IFGITLINK) {
      if (this.behindSymlink(e.path)) refuseSymlinks(this.repo, e.path);
      const h = this.gitlinkHead(e.path);
      return h === null || h === e.oid;
    }
    try {
      return this.hashFile(e.path, st, { entry: e }) === e.oid;
    } catch (err) {
      if (isErrno(err, "EACCES", "ENOENT")) return false;
      throw err;
    }
  }

  /** Whether the file differs from its entry. `st` may be passed when known; null means missing. */
  isModified(ix: Index, e: IndexEntry, st: Stat | null = this.lstat(e.path, () => {}), opts: { ignoreValid?: boolean } = {}): boolean {
    if (!opts.ignoreValid) {
      if (e.skipWorktree || e.assumeValid || e.upToDate) return false;
    }
    if (!st) return true;
    if (e.intentToAdd) return true;
    if (this.typeChanged(e, st) || this.modeChanged(e, st)) return true;
    if ((e.mode & S_IFMT) === S_IFGITLINK) return !this.contentMatches(e, st);
    if (this.statMatches(e, st) && !this.isRacy(ix, e)) return false;
    // The size alone settles it when no conversion can be involved.
    if (e.size !== 0 && e.size !== sizeForIndex(st.size) && this.converter().isIdentity(e.path)) return true;
    return !this.contentMatches(e, st);
  }

  /** Stricter than !isModified: old stat data counts as a change, since nobody refreshed the index. */
  isUnchanged(ix: Index, e: IndexEntry, st: Stat): boolean {
    return this.isFresh(ix, e, st) || (!e.intentToAdd && !this.typeChanged(e, st) && !this.modeChanged(e, st) && this.statMatches(e, st) && this.contentMatches(e, st));
  }
  /** Whether stat data alone proves that the file is as it was entered. */
  isFresh(ix: Index, e: IndexEntry, st: Stat): boolean {
    return e.upToDate || ((e.mode & S_IFMT) !== S_IFGITLINK && !e.intentToAdd && !this.typeChanged(e, st) && !this.modeChanged(e, st) && this.statMatches(e, st) && !this.isRacy(ix, e));
  }

  /** Take over the stat data when the content is unchanged; false when it is not. With `warn`, tell about its line endings. */
  refreshEntry(ix: Index, e: IndexEntry, st: Stat, warn = false): boolean {
    if (this.isModified(ix, e, st)) return false;
    if (warn && (st.mode & S_IFMT) === S_IFREG && !this.converter().isIdentity(e.path)) this.readBlob(e.path, st, { entry: e, check: "warn" });
    fillStat(e, st);
    ix.changed = true;
    return (e.upToDate = true);
  }

  /** Whether something that is no directory stands above a path. */
  blocked(path: BStr): boolean {
    for (let s = path.lastIndexOf("/"); s > 0; s = path.lastIndexOf("/", s - 1)) {
      const st = this.repo.ctx.fs.stat(this.abs(path.slice(0, s)));
      if (st) return !isDir(st.mode);
    }
    return false;
  }

  /** Update stat data of entries whose content is unchanged. Returns paths that need attention. */
  refresh(ix: Index, opts: { ignoreValid?: boolean; paths?: (p: BStr) => boolean } = {}): Refreshed {
    const out: Refreshed = { modified: [], missing: [], unmerged: [], typed: [] };
    let lastUnmerged = "";
    ix.askMonitor();
    for (const e of ix.rows) {
      if (e.stage !== 0) {
        if (lastUnmerged !== e.path && (!opts.paths || opts.paths(e.path))) out.unmerged.push(e.path);
        lastUnmerged = e.path;
        continue;
      }
      if (opts.paths && !opts.paths(e.path)) continue;
      if ((e.mode & S_IFMT) === S_IFDIR || e.upToDate) continue;
      if (e.skipWorktree || (e.assumeValid && !opts.ignoreValid)) continue;
      const link = (e.mode & S_IFMT) === S_IFGITLINK;
      const good = (): void => {
        e.upToDate = true;
        if (!ix.monitor || link) return;
        e.fsmonitorValid = true;
        ix.cacheChanged = true;
      };
      let shut = false;
      const st = this.lstat(e.path, () => (shut = true));
      if (!st) {
        (shut || this.blocked(e.path) ? out.modified : out.missing).push(e.path);
        continue;
      }
      if (e.intentToAdd) {
        out.modified.push(e.path);
        continue;
      }
      const same = this.statMatches(e, st) && !this.typeChanged(e, st) && !this.modeChanged(e, st);
      if (same && !link && !this.isRacy(ix, e)) {
        good();
        continue;
      }
      if (this.isModified(ix, e, st, { ignoreValid: true })) {
        if (e.assumeValid) {
          e.assumeValid = false;
          ix.changed = true;
        }
        if (this.typeChanged(e, st)) out.typed.push(e.path);
        out.modified.push(e.path);
        continue;
      }
      if (!same || !link) {
        if (!same) ix.changed = true;
        fillStat(e, st);
      }
      good();
    }
    return out;
  }

  /**
   * Before writing: an entry changed within the timestamp of the index would
   * look clean forever, so forget its size and force a real comparison.
   */
  markRacy(ix: Index): void {
    for (const e of ix.rows) {
      if (e.stage !== 0 || e.upToDate || e.size === 0 || !this.isRacy(ix, e)) continue;
      const st = this.lstat(e.path, () => {});
      if (st && this.statMatches(e, st) && !this.contentMatches(e, st)) e.size = 0;
    }
    ix.untracked?.forgetRecent((s) => this.isRecent(ix, s));
  }

  // ---- hashing and adding

  /** Bytes of a file or link as they stand. */
  readRaw(path: BStr, st: Stat): Uint8Array {
    if ((st.mode & S_IFMT) === S_IFLNK) return unbin(this.repo.ctx.fs.readlink(this.abs(path)));
    return this.repo.ctx.fs.readFile(this.abs(path));
  }

  /** Blob content for a file, after clean filters. `entry` is the one of the index, null when there is none; it is looked up when left out. */
  readBlob(path: BStr, st: Stat, opts: { entry?: IndexEntry | null; check?: boolean | "warn" } = {}): Uint8Array {
    const raw = this.readRaw(path, st);
    if ((st.mode & S_IFMT) === S_IFLNK) return raw;
    return this.converter().toGit(path, raw, {
      check: opts.check,
      indexHasCrlf: () => {
        const e = opts.entry === undefined ? (this.indexSource ??= lazyIndex(this.repo, true))()?.peek(path) : opts.entry;
        if (!e || (e.mode & S_IFMT) !== S_IFREG) return false;
        const o = this.repo.odb.tryRead(e.oid);
        return o !== null && isCrlfText(o.data);
      },
    });
  }

  hashFile(path: BStr, st: Stat, opts: { entry?: IndexEntry | null; write?: boolean; check?: boolean | "warn" } = {}): Oid {
    const { bigFiles } = this.repo;
    if (bigFiles.isBig(st.size) && (st.mode & S_IFMT) === S_IFREG && this.converter().isIdentity(path)) {
      using file = openSource(this.repo.ctx.fs, this.abs(path));
      return opts.write ? bigFiles.store(file) : bigFiles.hash(file);
    }
    const data = this.readBlob(path, st, opts);
    const { odb } = this.repo;
    return opts.write ? odb.transaction(() => odb.write("blob", data)) : odb.hash("blob", data);
  }

  /** Build the entry for the current state of a file, storing its blob. */
  entryFor(ix: Index, path: BStr, st: Stat, opts: { intent?: boolean; write?: boolean; renormalize?: boolean } = {}): IndexEntry {
    ix.askMonitor();
    const old = ix.get(path) ?? ix.get(path, 2);
    const mode = this.modeFor(st, old);
    const e = makeEntry(path, mode, this.repo.algo.emptyBlob);
    if (mode === MODE_GITLINK && !opts.intent) {
      e.oid = this.addableHead(path);
    } else if (opts.intent) {
      e.intentToAdd = true;
      if (opts.write !== false) this.repo.odb.write("blob", new Uint8Array(0));
      return e;
    } else {
      const type = st.mode & S_IFMT;
      if (type !== S_IFREG && type !== S_IFLNK) throw new GitError("INVALID_ARGUMENT", `${path}: can only add regular files, symbolic links or git-directories`);
      const write = opts.write ?? true;
      try {
        e.oid = this.hashFile(path, st, { entry: opts.renormalize ? null : old, write, check: write && !opts.renormalize });
      } catch (err) {
        if (isErrno(err, "EACCES", "EPERM", "EIO", "ENOENT")) throw new GitError("NOT_FOUND", `open("${path}"): ${strerror(err)}`);
        throw err;
      }
    }
    fillStat(e, st);
    e.upToDate = true;
    e.fsmonitorValid = ix.monitor !== null && mode !== MODE_GITLINK;
    return e;
  }

  // ---- writing files

  private made = new Set<BStr>();
  /** Create the directories a file needs, removing files that stand in the way when forced. */
  makeParents(path: BStr, force = true, root = this.root + "/"): void {
    const { fs } = this.repo.ctx;
    const dir = dirname(path);
    if (dir === "." || this.made.has(root + dir)) return;
    let at = -1;
    for (;;) {
      at = dir.indexOf("/", at + 1);
      const d = at < 0 ? dir : dir.slice(0, at);
      const abs = root + d;
      if (!this.made.has(abs)) {
        const st = fs.lstat(abs);
        if (!st) {
          mkdirs(fs, abs);
        } else if (!isDir(st.mode)) {
          if (!force) throw new GitError("WOULD_OVERWRITE", `cannot create directory at '${d}': File exists`);
          fs.unlink(abs);
          mkdirs(fs, abs);
        }
        this.made.add(abs);
      }
      if (at < 0) break;
    }
  }
  forgetMade(): void {
    this.made.clear();
    this.forgetDirs();
  }

  /** Write one entry to disk and record its stat data. */
  checkout(e: IndexEntry, opts: CheckoutOptions = {}): boolean {
    const { fs } = this.repo.ctx;
    // The directory of a prefix is taken as it is, symbolic links included.
    const lead = opts.prefix ?? "";
    const cut = lead.lastIndexOf("/") + 1;
    const root = isAbs(lead) ? lead.slice(0, cut) : `${this.root}/${lead.slice(0, cut)}`;
    const place = lead.slice(cut) + e.path;
    const abs = root + place;
    const type = e.mode & S_IFMT;
    const st = opts.prefix === undefined ? this.lstat(e.path, () => {}) : fs.lstat(abs);
    if (!st && opts.onlyExisting) return true;
    if (type === S_IFGITLINK && this.recurse && followsAlong(this.repo, e.path)) return this.checkoutSubmodule(e, st);
    if (st) {
      if (opts.index && this.isUnchanged(opts.index, e, st)) return true;
      if (!opts.force) {
        if (!opts.quiet) this.repo.ctx.err(`${lead}${e.path} already exists, no checkout\n`);
        return false;
      }
      if (isDir(st.mode)) {
        if (type === S_IFGITLINK) return true;
        removeTree(fs, abs);
        this.forgetMade();
      } else {
        try {
          fs.unlink(abs);
        } catch (err) {
          this.repo.ctx.error(`unable to unlink old '${e.path}': ${strerror(err)}`);
          return false;
        }
      }
    }
    if (cut) mkdirs(fs, root.slice(0, -1));
    this.makeParents(place, opts.force ?? false, root);
    if (opts.handOver?.(e, abs)) return true;
    try {
      if (type === S_IFGITLINK) {
        mkdirs(fs, abs);
      } else if (opts.content !== undefined || !this.pourFile(abs, e)) {
        const blob = opts.content === undefined ? this.repo.odb.tryRead(e.oid) : null;
        const data = opts.content ?? (blob?.type === "blob" ? blob.data : null);
        if (data === null) {
          this.repo.ctx.error(`unable to read sha1 file of ${e.path} (${e.oid})`);
          return false;
        }
        if (!this.writeBlob(abs, e.path, e.mode, data, { ...opts.meta, blob: e.oid }, opts.late)) return true;
      }
    } catch (err) {
      if (err instanceof GitError) throw err;
      this.repo.ctx.error(`unable to create file ${e.path}: ${strerror(err)}`);
      return false;
    }
    if (opts.refreshStat ?? opts.prefix === undefined) this.noteWritten(e, abs);
    return true;
  }
  /** Record the stat data of the file written for an entry. */
  noteWritten(e: IndexEntry, abs: BStr): void {
    const now = this.repo.ctx.fs.lstat(abs);
    if (!now) return;
    fillStat(e, now);
    e.upToDate = true;
    e.fsmonitorValid = false;
  }

  private checkoutSubmodule(e: IndexEntry, st: Stat | null): boolean {
    const { path } = e;
    const { repo, superPrefix } = this;
    const populated = st !== null && isPopulated(repo, path);
    const there = populated && isDir(st.mode);
    // A symbolic link to some repository is refused below.
    if (st && !isDir(st.mode) && !populated) repo.ctx.fs.unlink(this.abs(path));
    this.makeParents(path);
    if (!moveSubmodule(repo, path, there ? "HEAD" : null, e.oid, { force: there || st === null, superPrefix })) return false;
    const now = repo.ctx.fs.lstat(this.abs(path));
    if (now) fillStat(e, now);
    e.upToDate = true;
    return true;
  }

  /** Put blob content at an absolute path as a file or symlink, converted for `path`. False when a filter hands it in later. */
  writeBlob(abs: BStr, path: BStr, mode: number, data: Uint8Array, meta?: SmudgeMeta, late?: LateFiles): boolean {
    const { fs } = this.repo.ctx;
    if ((mode & S_IFMT) === S_IFLNK && this.symlinks) {
      let target = "";
      for (const c of data) target += String.fromCharCode(c);
      fs.symlink(target, abs);
      return true;
    }
    const out = (mode & S_IFMT) === S_IFLNK ? data : this.writeConverter().toWorktree(path, data, { ...meta, checkout: true }, late);
    if (!out) return false;
    this.createFile(abs, mode, out);
    return true;
  }

  /** Write a file too big for memory; false when it is not, or has to be converted. */
  private pourFile(abs: BStr, e: IndexEntry): boolean {
    const { ctx, odb, bigFiles } = this.repo;
    const at = odb.findPacked(e.oid);
    if (!at) return false;
    const { size } = at.pack.entry(at.offset);
    // Small files go through memory whatever the settings say.
    if (size < 1 << 20 || !bigFiles.isBig(size) || (e.mode & S_IFMT) !== S_IFREG || !this.writeConverter().isIdentity(e.path)) return false;
    const fd = ctx.fs.open(abs, "wx", permissions(e.mode));
    try {
      pourObject(odb, e.oid, (data) => ctx.fs.write(fd, data));
    } finally {
      ctx.fs.close(fd);
    }
    return true;
  }

  /** Write a new file; fails when there is something at the path. */
  createFile(abs: BStr, mode: number, data: Uint8Array): void {
    this.repo.ctx.fs.writeFile(abs, data, { flag: "wx", mode: permissions(mode) });
  }

  /** Delete a tracked file, or a submodule when there is nothing in it, and the directories it leaves empty. */
  remove(path: BStr, opts: { keepDirs?: boolean; link?: boolean } = {}): boolean {
    const { fs } = this.repo.ctx;
    if (this.behindSymlink(path)) return true;
    if (opts.link && this.recurse) moveSubmodule(this.repo, path, "HEAD", null, { force: true, superPrefix: this.superPrefix });
    const abs = this.abs(path);
    const st = fs.lstat(abs);
    // Without a file, its directory may be empty all the same.
    if (st) {
      try {
        if (opts.link) fs.rmdir(abs);
        else fs.unlink(abs);
      } catch (e) {
        // What is left in a submodule or took its place may stay.
        this.repo.ctx.warning(`unable to ${opts.link ? "rmdir" : "unlink"} '${path}': ${strerror(e)}`);
        return opts.link === true;
      }
    }
    if (!opts.keepDirs) this.removeEmptyParents(path);
    return true;
  }
  removeEmptyParents(path: BStr): void {
    const { fs, startDir } = this.repo.ctx;
    let d = dirname(path);
    while (d !== "." && d !== "") {
      const abs = this.abs(d);
      if (abs === startDir) return;
      try {
        fs.rmdir(abs);
      } catch {
        return;
      }
      this.made.delete(abs);
      this.forgetDirs();
      d = dirname(d);
    }
  }
}

export { MODE_TREE, fatal };
