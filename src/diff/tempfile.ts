import type { Context } from "../context.js";
import { S_IFGITLINK, S_IFLNK, S_IFMT } from "../platform/types.js";
import type { Repository } from "../repository.js";
import { toHex, type BStr } from "../util/bytes.js";
import { removeTree } from "../util/fsutil.js";
import { baseName } from "./rename.js";
import { sideBytes } from "./content.js";
import type { DiffContext } from "./diffcore.js";
import type { DiffSide } from "./types.js";

export function tempDir(ctx: Context): BStr {
  const t = ctx.env["TMPDIR"];
  return t ? t.replace(/\/+$/, "") : "/tmp";
}

/** A new private directory for scratch files. */
export function makeTempDir(ctx: Context, name: string): BStr {
  for (let i = 0; ; i++) {
    const dir = `${tempDir(ctx)}/${name}${toHex(ctx.platform.randomBytes(3))}`;
    try {
      ctx.fs.mkdir(dir, 0o700);
      return dir;
    } catch (e) {
      if (i > 20) throw e;
    }
  }
}

/**
 * Run `use` with a function that names a file holding the content of a side:
 * the work-tree file itself where possible, otherwise a copy that is deleted
 * afterwards.
 */
export function withTempFiles<T>(ctx: Context, repo: Repository | null, cx: DiffContext, use: (file: (s: DiffSide) => BStr) => T): T {
  const made: BStr[] = [];
  const undo = ctx.onExit(() => made.forEach((d) => removeTree(ctx.fs, d)));
  try {
    return use((s) => {
      if (s.mode === 0) return "/dev/null";
      const type = s.mode & S_IFMT;
      if (type !== S_IFLNK && type !== S_IFGITLINK) {
        if (s.file !== undefined) return s.file;
        if (s.worktree) return s.path;
      }
      const dir = makeTempDir(ctx, "git-blob-");
      made.push(dir);
      const path = `${dir}/${baseName(s.path)}`;
      let data = sideBytes(s, repo, cx);
      if (type !== S_IFLNK && type !== S_IFGITLINK && cx.wt) data = cx.wt.converter("checkout").toWorktree(s.path, data);
      ctx.fs.writeFile(path, data, { mode: 0o600 });
      return path;
    });
  } finally {
    undo();
    for (const d of made) removeTree(ctx.fs, d);
  }
}
