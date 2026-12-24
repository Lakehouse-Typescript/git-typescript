import type { Context } from "../context.js";
import { toHex, unbin, type BStr } from "./bytes.js";
import { fatal, isErrno, strerror, type GitError } from "./errors.js";
import { removeFile } from "./fsutil.js";

const cannotCreate = (path: BStr, why: BStr): GitError => fatal(`Unable to create temporary file '${path}': ${why}`);

/** The system's place for temporary files. A new file system in memory gets one when it is needed. */
export function tempDir(ctx: Context): BStr {
  const set = ctx.env["TMPDIR"];
  if (!set && !ctx.fs.stat("/tmp")) ctx.fs.mkdir("/tmp", 0o1777);
  return set || "/tmp";
}

/** A private file for another program to read; removed by `remove`, or at the latest when the command ends. */
export class TempFile {
  private readonly forget: () => void;
  private constructor(
    private readonly ctx: Context,
    readonly path: BStr,
  ) {
    this.forget = ctx.onExit(() => this.remove());
  }

  /** `prefix` starts the file name; It is in `dir`. `fail` makes the error. */
  static create(ctx: Context, prefix: BStr, data: BStr | Uint8Array, dir: BStr = tempDir(ctx), fail = cannotCreate, mode = 0o600): TempFile {
    for (;;) {
      const path = `${dir}/${prefix}${toHex(ctx.platform.randomBytes(4))}`;
      try {
        ctx.fs.writeFile(path, typeof data === "string" ? unbin(data) : data, { flag: "wx", mode });
        return new TempFile(ctx, path);
      } catch (e) {
        if (!isErrno(e, "EEXIST")) throw fail(path, strerror(e));
      }
    }
  }

  remove(): void {
    removeFile(this.ctx.fs, this.path);
    this.forget();
  }
  [Symbol.dispose](): void {
    this.remove();
  }
}
