import type { Context } from "../context.js";
import type { IndexEntry } from "../index/index.js";
import { MODE_EXEC, MODE_FILE, MODE_GITLINK, MODE_LINK } from "../objects/tree.js";
import { isDir, isLnk, S_IFMT, type Stat } from "../platform/types.js";
import { unbin, type BStr } from "../util/bytes.js";
import { mkdirs, removeEmptyParents } from "../util/fsutil.js";
import { dirname } from "../util/paths.js";
import type { WorkTree } from "../worktree/worktree.js";

/** The files a patch is applied to: a work tree, or just what is below the current directory. */
export class PatchFiles {
  readonly root: BStr;
  constructor(
    private readonly ctx: Context,
    readonly wt: WorkTree | null,
  ) {
    this.root = wt?.root ?? ctx.cwd;
  }

  abs(path: BStr): BStr {
    return path.startsWith("/") ? path : this.root === "/" ? `/${path}` : `${this.root}/${path}`;
  }
  lstat(path: BStr): Stat | null {
    return this.ctx.fs.lstat(this.abs(path));
  }
  /** Why there is no such file. */
  missing(path: BStr): "ENOENT" | "ENOTDIR" {
    for (let s = path.lastIndexOf("/"); s > 0; s = path.lastIndexOf("/", s - 1)) {
      const st = this.ctx.fs.stat(this.abs(path.slice(0, s)));
      if (st) return isDir(st.mode) ? "ENOENT" : "ENOTDIR";
    }
    return "ENOENT";
  }
  behindSymlink(path: BStr): boolean {
    for (let s = path.indexOf("/", 1); s >= 0; s = path.indexOf("/", s + 1)) {
      const st = this.lstat(path.slice(0, s));
      if (!st) return false;
      if (isLnk(st.mode)) return true;
    }
    return false;
  }

  mode(st: Stat, entry: IndexEntry | null): number {
    if (this.wt) return this.wt.modeFor(st, entry);
    return isDir(st.mode) ? MODE_GITLINK : isLnk(st.mode) ? MODE_LINK : st.mode & 0o100 ? MODE_EXEC : MODE_FILE;
  }

  /** Content as git would store it. `crlf`: the patch has the line ends of the file, so leave those alone. */
  read(path: BStr, st: Stat, crlf: boolean): Uint8Array {
    if (!this.wt) return isLnk(st.mode) ? unbin(this.ctx.fs.readlink(this.abs(path))) : this.ctx.fs.readFile(this.abs(path));
    if (isLnk(st.mode)) return this.wt.readRaw(path, st);
    return this.wt.converter().toGit(path, this.wt.readRaw(path, st), { keepCrlf: crlf, indexHasCrlf: () => false });
  }

  write(path: BStr, mode: number, data: Uint8Array): void {
    const { fs } = this.ctx;
    const abs = this.abs(path);
    mkdirs(fs, dirname(abs));
    const there = fs.lstat(abs);
    if ((mode & S_IFMT) === MODE_GITLINK) {
      if (!there) fs.mkdir(abs);
      return;
    }
    if (there && isDir(there.mode)) fs.rmdir(abs);
    else if (there) fs.unlink(abs);
    if (this.wt) this.wt.writeBlob(abs, path, mode, data);
    else if ((mode & S_IFMT) === (MODE_LINK & S_IFMT)) fs.symlink(String.fromCharCode(...data), abs);
    else fs.writeFile(abs, data, { flag: "wx", mode: mode & 0o100 ? 0o777 : 0o666 });
  }

  /** Delete a file; `emptied` takes the directories along that this leaves empty. */
  remove(path: BStr, mode: number, emptied: boolean): void {
    const { fs } = this.ctx;
    const abs = this.abs(path);
    const st = fs.lstat(abs);
    if (st) {
      try {
        if (mode === MODE_GITLINK || isDir(st.mode)) fs.rmdir(abs);
        else fs.unlink(abs);
      } catch {
        return;
      }
    }
    if (emptied) removeEmptyParents(fs, abs, this.root, this.ctx.startDir);
  }
}
