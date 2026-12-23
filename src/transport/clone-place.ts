import type { Context } from "../context.js";
import { isDir } from "../platform/types.js";
import type { BStr } from "../util/bytes.js";
import { fatal, strerror } from "../util/errors.js";
import { mkdirs, readDirOrEmpty, removeTree } from "../util/fsutil.js";
import { basename, dirname } from "../util/paths.js";

/** The directories of a new clone, which disappear again when it does not work out. */
export class ClonePlace {
  private readonly made: { dir: BStr; whole: boolean }[] = [];
  private forget: (() => void) | null;

  constructor(private readonly ctx: Context) {
    this.forget = ctx.onExit(() => this.discard());
  }

  /** Whether something is in the way. */
  static taken(ctx: Context, name: BStr): boolean {
    if (name === "") return false;
    const dir = ctx.abs(name);
    const st = ctx.fs.stat(dir);
    return st !== null && (!isDir(st.mode) || readDirOrEmpty(ctx.fs, dir).length > 0);
  }

  /** Make a directory, or use an empty one. `shown` is its name for complaints. */
  make(dir: BStr, shown: BStr): void {
    const { fs } = this.ctx;
    if (shown === "") throw fatal("could not create work tree dir '': No such file or directory", "FATAL");
    this.parents(dir, shown);
    const old = fs.stat(dir);
    if (old && isDir(old.mode)) {
      this.made.push({ dir, whole: false });
      return;
    }
    try {
      fs.mkdir(dir);
    } catch (e) {
      throw fatal(`could not create work tree dir '${shown}': ${strerror(e)}`, "FATAL");
    }
    this.made.push({ dir, whole: true });
  }

  parents(dir: BStr, shown: BStr): void {
    try {
      mkdirs(this.ctx.fs, dirname(dir));
    } catch (e) {
      throw fatal(`could not create leading directories of '${shown}': ${strerror(e)}`, "FATAL");
    }
  }

  /** A directory, or file, that somebody else makes. */
  expect(path: BStr): void {
    this.made.push({ dir: path, whole: this.ctx.fs.stat(path) === null });
  }

  /** It worked: leave everything there. */
  keep(): void {
    this.forget?.();
    this.forget = null;
  }

  /** Remove what was made; directories that had been there before are only emptied. */
  discard(): void {
    if (!this.forget) return;
    this.keep();
    const { fs } = this.ctx;
    for (const { dir, whole } of this.made.reverse()) {
      if (whole) removeTree(fs, dir);
      else for (const e of readDirOrEmpty(fs, dir)) removeTree(fs, `${dir}/${e.name}`);
    }
  }
}

/** Links on the way are followed, the last part need not exist. */
export function realPlace(ctx: Context, dir: BStr): BStr {
  const { fs } = ctx;
  try {
    const up = fs.realpath(dirname(dir));
    return `${up === "/" ? "" : up}/${basename(dir)}`;
  } catch (e) {
    let gap = dirname(dir);
    while (!fs.stat(dirname(gap))) gap = dirname(gap);
    throw fatal(`Invalid path '${gap}': ${strerror(e)}`, "FATAL");
  }
}
