import { modeType } from "../objects/tree.js";
import type { Index } from "../index/index.js";
import type { Repository } from "../repository.js";
import { isDir, S_IFLNK, S_IFMT, type DirEntry, type EntryKind, type Stat } from "../platform/types.js";
import { isGitDir, readGitFile } from "../setup.js";
import type { BStr } from "../util/bytes.js";
import { isErrno, isMissing, strerror } from "../util/errors.js";
import { Ignore } from "./ignore.js";
import type { Pathspec } from "./pathspec.js";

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

export function listUntracked(repo: Repository, ix: Index, o: UntrackedOptions = {}): UntrackedResult {
  const w = new Walker(repo, ix, o);
  w.start(o.base ?? "");
  const sort = (l: BStr[]): BStr[] => l.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return { untracked: sort(w.untracked), ignored: sort(w.ignored) };
}

class Walker {
  untracked: BStr[] = [];
  ignored: BStr[] = [];
  private readonly ignore: Ignore | null;
  private readonly spec: Pathspec | null;
  private readonly root: BStr;
  private readonly wantIgnored: boolean;

  constructor(
    private readonly repo: Repository,
    private readonly ix: Index,
    private readonly o: UntrackedOptions,
  ) {
    this.ignore = o.ignore === undefined ? new Ignore(repo, { standard: true, index: () => ix }) : o.ignore;
    this.spec = o.pathspec && !o.pathspec.empty ? o.pathspec : null;
    this.root = repo.requireWorkTree() + "/";
    this.wantIgnored = (o.ignored ?? "no") !== "no";
  }

  /** First entry in [from, to) that is not before `key`. */
  private seek(key: BStr, from: number, to: number): number {
    const { entries } = this.ix;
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
    const st = fs.lstat(dot);
    if (!st) return false;
    try {
      return isDir(st.mode) ? isGitDir(this.repo.ctx, dot) : readGitFile(this.repo.ctx, dot) !== null;
    } catch {
      return false;
    }
  }

  /** Go straight to the directory that all pathspecs share, then look around there. */
  start(base: BStr): void {
    const all = this.ix.entries.length;
    const lead = base === "" ? (this.spec?.commonDir() ?? "") : "";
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
      const st = ctx.fs.lstat(this.root + dir);
      if (!st || !isDir(st.mode)) {
        if (!first && ((st?.mode ?? 0) & S_IFMT) !== S_IFLNK) closed(st);
        return;
      }
      from = this.seek(dir, from, to);
      if (this.ix.entries[from]?.path === dir) return;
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
  walk(dir: BStr, from: number, to: number, inIgnored: boolean): number {
    let holds = NOTHING;
    const { entries } = this.ix;
    for (const e of this.read(dir)) {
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
        holds |= this.file(path, inIgnored);
        continue;
      }
      const below = path + "/";
      const first = this.seek(below, at, to);
      if (first < to && entries[first]!.path.startsWith(below)) {
        const sparseDir = entries[first]!.path === below;
        if (sparseDir) continue;
        if (this.spec && !this.mayHold(path)) continue;
        this.walk(below, first, this.seek(path + "0", first, to), inIgnored);
        continue;
      }
      holds |= this.directory(path, inIgnored);
    }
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

  /** Whether an untracked directory has anything worth naming it for; stops at the first find. */
  private holdsUntracked(dir: BStr): boolean {
    const dirs: BStr[] = [];
    for (const e of this.read(dir)) {
      const path = dir + e.name;
      const kind = this.kind(path, e.kind);
      if (kind === "dir") {
        if (e.name !== ".git") dirs.push(path);
      } else if (kind !== "other" && e.name !== ".git" && !this.ignore?.ignored(path, false) && (!this.spec || this.spec.matches(path))) return true;
    }
    return dirs.some((d) => !this.ignore?.ignored(d, true) && (this.isRepository(d) || this.holdsUntracked(d + "/")));
  }

  /** A directory without tracked files. */
  private directory(path: BStr, inIgnored: boolean): number {
    const { o, spec } = this;
    if (spec && !this.mayHold(path)) return NOTHING;
    const whole = !spec || spec.covers(path);
    const shown = path + "/";
    const ignored = inIgnored || (this.ignore?.ignored(path, true) ?? false);
    if (ignored && !this.wantIgnored) return IGNORED;
    if (!o.enterRepositories && this.isRepository(path)) {
      if (!whole) return NOTHING;
      if (ignored) this.ignored.push(shown);
      else if (!o.onlyIgnored) this.untracked.push(shown);
      return ignored ? IGNORED : UNTRACKED;
    }
    if (ignored && o.ignored === "matching" && whole) {
      this.ignored.push(shown);
      return IGNORED;
    }
    const collapse = (o.collapse ?? false) && whole;
    if (!collapse) return this.walk(shown, 0, 0, ignored);
    if (!this.wantIgnored && !o.emptyDirs) {
      if (!this.holdsUntracked(shown)) return NOTHING;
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
      for (const x of inner) i.push(x);
      return holds;
    }
    if (holds & IGNORED) {
      if (o.ignored === "traditional" || ignored) i.push(shown);
      else for (const x of inner) i.push(x);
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
