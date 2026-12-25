import { modeType } from "../objects/tree.js";
import type { Index } from "../index/index.js";
import type { Repository } from "../repository.js";
import { isDir, S_IFLNK, S_IFMT, type DirEntry, type EntryKind, type Stat } from "../platform/types.js";
import { isGitDir, readGitFile } from "../setup.js";
import type { BStr } from "../util/bytes.js";
import { isErrno, isMissing, strerror } from "../util/errors.js";
import { Ignore } from "./ignore.js";
import type { Pathspec } from "./pathspec.js";
import type { CachedDir } from "../index/untracked-cache.js";
import { UntrackedMemory } from "./untracked-memory.js";
import type { WorkTree } from "./worktree.js";

/** Listing files that git does not track. */

export interface UntrackedOptions {
  /** Show a directory without tracked files as "dir/" instead of its contents. */
  collapse?: boolean;
  /** Also show directories that hold nothing at all. Only with `collapse`. */
  emptyDirs?: boolean;
  /** What to do with ignored paths: "matching" lists exactly what a pattern names. */
  ignored?: "no" | "traditional" | "matching";
  /** Leave out untracked paths, list only ignored ones. */
  onlyIgnored?: boolean;
  /** Descend into other repositories instead of naming them. */
  enterRepositories?: boolean;
  /** Patterns to use; null for none. */
  ignore?: Ignore | null;
  pathspec?: Pathspec | null;
  /** Start here, a directory with a trailing slash. */
  base?: BStr;
  /** Name a directory as a whole even if the index has a file in its place. */
  overFiles?: boolean;
  /** Use the untracked cache, if there is one, and keep it up to date. */
  wt?: WorkTree;
}

export interface UntrackedResult {
  /** Files, and directories with a trailing slash. */
  untracked: BStr[];
  ignored: BStr[];
}

/** What a directory turned out to hold. */
const NOTHING = 0;
const IGNORED = 1;
const UNTRACKED = 2;

/** Whether a listed directory is where the index has a file. */
export const isOverFile = (ix: Index, path: BStr): boolean => path.endsWith("/") && ix.has(path.slice(0, -1));

export function listUntracked(repo: Repository, ix: Index, o: UntrackedOptions = {}): UntrackedResult {
  const whole = !o.base && !o.emptyDirs && !o.onlyIgnored && (o.ignored ?? "no") === "no" && o.ignore === undefined && (!o.pathspec || o.pathspec.empty);
  const memory = whole && o.wt && ix.hasUntracked ? UntrackedMemory.open(repo, ix, o.wt, o.collapse ?? false) : null;
  const w = new Walker(repo, ix, o, memory);
  w.start(o.base ?? "");
  if (memory?.worthSaving) ix.cacheChanged = true;
  const sort = (l: BStr[]): BStr[] => (o.overFiles ? l : l.filter((p) => !isOverFile(ix, p))).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return { untracked: sort(w.untracked), ignored: sort(w.ignored) };
}

export class Walker {
  untracked: BStr[] = [];
  ignored: BStr[] = [];
  dirsSeen = 0;
  pathsSeen = 0;
  private readonly ignore: Ignore | null;
  private readonly spec: Pathspec | null;
  private readonly root: BStr;
  private readonly wantIgnored: boolean;

  constructor(
    private readonly repo: Repository,
    private readonly ix: Index,
    private readonly o: UntrackedOptions,
    private readonly memory: UntrackedMemory | null = null,
  ) {
    this.ignore = o.ignore === undefined ? new Ignore(repo, { standard: true, index: () => ix, ...(memory ? { onRules: memory.onRules } : {}) }) : o.ignore;
    this.spec = o.pathspec && !o.pathspec.empty ? o.pathspec : null;
    const top = repo.requireWorkTree();
    this.root = top === "/" ? top : top + "/";
    this.wantIgnored = (o.ignored ?? "no") !== "no";
  }

  /** First entry in [from, to) that is not before `key`. */
  private seek(key: BStr, from: number, to: number): number {
    const entries = this.ix.rows;
    while (from < to) {
      const mid = (from + to) >>> 1;
      if (entries[mid]!.path < key) from = mid + 1;
      else to = mid;
    }
    return from;
  }

  private read(dir: BStr): DirEntry[] {
    const { ctx } = this.repo;
    try {
      return ctx.fs.readdir(this.root + dir);
    } catch (e) {
      if (isMissing(e)) return [];
      if (isErrno(e, "EACCES", "EPERM")) {
        ctx.warning(`could not open directory '${dir === "" ? "." : dir}': ${strerror(e)}`);
        return [];
      }
      throw e;
    }
  }

  /** Everything in a directory but .git. */
  list(dir: BStr): { path: BStr; dir: boolean }[] {
    return this.read(dir)
      .filter((e) => e.name !== ".git")
      .map((e) => ({ path: dir + e.name, dir: this.kind(dir + e.name, e.kind) === "dir" }));
  }

  private kind(path: BStr, k: EntryKind): EntryKind {
    if (k !== "other") return k;
    const st = this.repo.ctx.fs.lstat(this.root + path);
    if (!st) return "other";
    if (isDir(st.mode)) return "dir";
    const t = st.mode & S_IFMT;
    return t === 0o100000 ? "file" : t === 0o120000 ? "symlink" : "other";
  }

  isRepository(path: BStr): boolean {
    const { fs } = this.repo.ctx;
    const dot = `${this.root}${path}/.git`;
    if (dot === this.repo.gitDir || dot === this.repo.commonDir) return false;
    try {
      const st = fs.lstat(dot);
      if (!st) return false;
      return isDir(st.mode) ? isGitDir(this.repo.ctx, dot) : readGitFile(this.repo.ctx, dot) !== null;
    } catch (e) {
      // A file that cannot be read may well lead to one.
      return isErrno(e, "EACCES") && fs.access(this.root + path, 1);
    }
  }

  /** Go straight to the directory that all pathspecs share, then look around there. */
  start(base: BStr): void {
    const { trace } = this.repo.ctx;
    const lead = base === "" ? (this.spec?.commonDir() ?? "") : "";
    trace.region("dir", "read_directory", () => {
      this.enter(base, lead);
      trace.data("read_directory", "path", lead === "" ? base : lead + "/");
      trace.data("read_directory", "directories-visited", this.dirsSeen);
      trace.data("read_directory", "paths-visited", this.pathsSeen);
      this.memory?.report();
    });
  }
  private enter(base: BStr, lead: BStr): void {
    const all = this.ix.rows.length;
    const { memory } = this;
    if (memory) {
      memory.checkOuterRules(this.ignore!);
      this.walk("", 0, all, false, memory.root);
      return;
    }
    if (lead === "") {
      this.walk(base, 0, all, false);
      return;
    }
    const { ctx } = this.repo;
    const closed = (st: Stat | null): void => void ctx.warning(`could not open directory '${lead}/': ${st ? "Not a directory" : "No such file or directory"}`);
    let from = 0;
    let to = all;
    for (let at = lead.indexOf("/"), first = true; ; at = lead.indexOf("/", at + 1), first = false) {
      const dir = at < 0 ? lead : lead.slice(0, at);
      if (/(^|\/)\.git$/.test(dir)) return;
      const st = ctx.fs.lstat(this.root + dir);
      if (!st || !isDir(st.mode)) {
        if (!first && ((st?.mode ?? 0) & S_IFMT) !== S_IFLNK) closed(st);
        return;
      }
      from = this.seek(dir, from, to);
      const own = this.ix.rows[from];
      if (own?.path === dir && modeType(own.mode) === "commit") return;
      if (!this.wantIgnored && this.ignore?.ignored(dir, true)) return;
      from = this.seek(dir + "/", from, to);
      to = this.seek(dir + "0", from, to);
      if (from === to) {
        // Nothing here is tracked, so the directory may well be listed as a whole.
        const last = ctx.fs.lstat(`${this.root}${lead}`);
        if (last && isDir(last.mode)) this.directory(dir, false);
        else closed(last);
        return;
      }
      if (at < 0) break;
    }
    this.walk(lead + "/", from, to, false);
  }

  /** Visit a directory; the entries of the index in [from, to) include all that lie below it. */
  walk(dir: BStr, from: number, to: number, inIgnored: boolean, known: CachedDir | null = null): number {
    this.dirsSeen++;
    const { memory } = this;
    if (known && memory!.knows(dir, known, false, this.ignore!)) return this.recall(dir, from, to, known);
    const done = known && memory!.begin(dir, known, false);
    let holds = NOTHING;
    const entries = this.ix.rows;
    for (const e of this.read(dir)) {
      this.pathsSeen++;
      if (e.name === ".git") continue;
      const path = dir + e.name;
      const kind = this.kind(path, e.kind);
      if (kind === "other") continue;
      const at = this.seek(path, from, to);
      if (entries[at]?.path === path) {
        // A tracked submodule stands where the directory is.
        if (kind !== "dir" || modeType(entries[at]!.mode) === "commit") continue;
      }
      if (kind !== "dir") {
        if (at < to && entries[at]!.path === path) continue;
        if (this.spec && !this.spec.matches(path)) continue;
        const found = this.file(path, inIgnored);
        if (found === UNTRACKED) known?.untracked.push(e.name);
        holds |= found;
        continue;
      }
      holds |= this.subdirectory(path, e.name, at, to, inIgnored, known);
    }
    done?.();
    return holds;
  }

  /** Go through a directory that has not changed; those below it may have. */
  private recall(dir: BStr, from: number, to: number, known: CachedDir): number {
    let holds = NOTHING;
    this.pathsSeen += known.untracked.length + known.dirs.size;
    const names = new Set(known.dirs.keys());
    const files: BStr[] = [];
    for (const n of known.untracked) {
      if (n.endsWith("/")) names.add(n.slice(0, -1));
      else files.push(n);
    }
    known.untracked = files;
    for (const n of files) {
      this.untracked.push(dir + n);
      holds = UNTRACKED;
    }
    for (const n of names) holds |= this.subdirectory(dir + n, n, this.seek(dir + n, from, to), to, false, known, true);
    return holds;
  }

  /** A directory inside another; [from, to) of the index includes all that lies below it. */
  private subdirectory(path: BStr, name: BStr, from: number, to: number, inIgnored: boolean, parent: CachedDir | null, sameParent = false): number {
    const entries = this.ix.rows;
    const below = path + "/";
    const first = this.seek(below, from, to);
    if (first < to && entries[first]!.path.startsWith(below)) {
      const sparseDir = entries[first]!.path === below;
      if (!sparseDir && (!this.spec || this.mayHold(path))) this.walk(below, first, this.seek(path + "0", first, to), inIgnored, parent && this.memory!.child(parent, name));
      return NOTHING;
    }
    const n = this.untracked.length;
    const holds = this.directory(path, inIgnored, parent && { dir: parent, name, same: sameParent });
    if (parent && this.untracked.length > n && this.untracked[n] === below) parent.untracked.push(name + "/");
    return holds;
  }

  private mayHold(dir: BStr): boolean {
    return this.spec!.mayContain(dir) || this.spec!.matches(dir, true);
  }

  private file(path: BStr, inIgnored: boolean): number {
    if (inIgnored || this.ignore?.ignored(path, false)) {
      if (this.wantIgnored) this.ignored.push(path);
      return IGNORED;
    }
    if (!this.o.onlyIgnored) this.untracked.push(path);
    return UNTRACKED;
  }

  /** Whether a directory is as it was; if the one above it is, too, neither ignore patterns nor a repository can have come into play. */
  private isKnown(path: BStr, parent: CachedDir, name: BStr, checkOnly: boolean): boolean {
    const d = parent.dirs.get(name);
    return d !== undefined && this.memory!.knows(path, d, checkOnly, this.ignore!);
  }

  /** Whether an untracked directory has anything worth naming it for; stops at the first find. */
  private holdsUntracked(dir: BStr, known: CachedDir | null = null): boolean {
    this.dirsSeen++;
    const { memory } = this;
    const inside = (name: BStr, sameParent = false): boolean => {
      const d = dir + name;
      if (!(sameParent && this.isKnown(d + "/", known!, name, true))) {
        if (this.ignore?.ignored(d, true)) return false;
        if (this.isRepository(d)) {
          known?.untracked.push(name + "/");
          return true;
        }
      }
      if (!this.holdsUntracked(d + "/", known && memory!.child(known, name))) return false;
      known?.untracked.push(name + "/");
      return true;
    };
    if (known && memory!.knows(dir, known, true, this.ignore!)) {
      const names = known.untracked;
      this.pathsSeen += names.length || known.dirs.size;
      if (names.some((n) => !n.endsWith("/"))) return true;
      known.untracked = [];
      if (names.length) {
        if (names.some((n) => inside(n.slice(0, -1), true))) return true;
        // The rest of the directory was not looked at when this was found.
      } else return [...known.dirs.keys()].some((n) => inside(n, true));
    }
    const done = known && memory!.begin(dir, known, true);
    const dirs: BStr[] = [];
    const found = (name: BStr): boolean => {
      known?.untracked.push(name);
      return true;
    };
    const any =
      this.read(dir).some((e) => {
        this.pathsSeen++;
        const path = dir + e.name;
        const kind = this.kind(path, e.kind);
        if (kind === "other" || e.name === ".git") return false;
        if (kind === "dir") dirs.push(e.name);
        else if (!this.ignore?.ignored(path, false) && (!this.spec || this.spec.matches(path))) return found(e.name);
        return false;
      }) || dirs.some((n) => inside(n));
    done?.();
    return any;
  }

  private holdsFiles(dir: BStr): boolean {
    return this.list(dir).some((e) => e.dir ? this.holdsFiles(e.path + "/") : !this.spec || this.spec.matches(e.path));
  }

  /** A directory without tracked files. */
  private directory(path: BStr, inIgnored: boolean, place: { dir: CachedDir; name: BStr; same: boolean } | null = null): number {
    const { o, spec } = this;
    if (spec && !spec.mayEnter(path)) return NOTHING;
    const whole = !spec || spec.covers(path);
    const shown = path + "/";
    const same = place?.same && this.isKnown(shown, place.dir, place.name, o.collapse ?? false);
    const ignored = !same && (inIgnored || (this.ignore?.ignored(path, true) ?? false));
    if (ignored && !this.wantIgnored) return IGNORED;
    // The files of ignored directories are looked at one by one.
    if (!ignored && spec?.leavesOut(path)) return NOTHING;
    if (!same && !o.enterRepositories && this.isRepository(path)) {
      if (!whole) return NOTHING;
      if (ignored) this.ignored.push(shown);
      else if (!o.onlyIgnored) this.untracked.push(shown);
      return ignored ? IGNORED : UNTRACKED;
    }
    // ls-files -oi --directory names the ignored directory as soon as the
    // pathspec reaches it. Only --no-empty-directory needs a matching file.
    if (ignored && o.ignored === "matching" && (whole || (o.onlyIgnored && o.collapse))) {
      if (o.emptyDirs === false && !this.holdsFiles(shown)) return NOTHING;
      this.ignored.push(shown);
      return IGNORED;
    }
    const collapse = (o.collapse ?? false) && whole;
    const known = place && this.memory!.child(place.dir, place.name);
    if (!collapse) return this.walk(shown, 0, 0, ignored, known);
    if (!this.wantIgnored) {
      if (!o.emptyDirs && !this.holdsUntracked(shown, known)) return NOTHING;
      if (!o.onlyIgnored) this.untracked.push(shown);
      return UNTRACKED;
    }
    // Look inside first: what is found decides how the directory itself is listed.
    const { untracked: u, ignored: i } = this;
    this.untracked = [];
    this.ignored = [];
    const holds = this.walk(shown, 0, 0, ignored);
    const inner = this.ignored;
    this.untracked = u;
    this.ignored = i;
    if (holds & UNTRACKED) {
      if (!o.onlyIgnored) u.push(shown);
      if (o.emptyDirs !== false) for (const x of inner) i.push(x);
      return holds;
    }
    if (holds & IGNORED) {
      const named = o.ignored === "traditional" || ignored || o.emptyDirs !== undefined;
      if (named) i.push(shown);
      for (const x of inner) if (!named || o.emptyDirs) i.push(x);
      return IGNORED;
    }
    if (o.emptyDirs) {
      if (ignored) i.push(shown);
      else if (!o.onlyIgnored) u.push(shown);
      return ignored ? IGNORED : UNTRACKED;
    }
    return NOTHING;
  }
}
