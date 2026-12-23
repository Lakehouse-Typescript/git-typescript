import type { Context } from "../context.js";
import { unbin, type BStr } from "./bytes.js";
import { GitError, isErrno, strerror } from "./errors.js";
import { removeFile } from "./fsutil.js";

/** Text git shows when it cannot take a lock. */
export function lockMessage(path: BStr, e: unknown): string {
  let msg = `Unable to create '${path}.lock': ${strerror(e)}.`;
  if (isErrno(e, "EEXIST")) {
    msg +=
      "\n\nAnother git process seems to be running in this repository, e.g.\n" +
      "an editor opened by 'git commit'. Please make sure all processes\n" +
      "are terminated then try again. If it still fails, a git process\n" +
      "may have crashed in this repository earlier:\nremove the file manually to continue.";
  } else {
    msg = `Unable to create '${path}.lock': ${strerror(e)}`;
  }
  return msg;
}

/** `<path>.lock`, which becomes `path` on commit and disappears on rollback. */
export class LockFile {
  private done = false;
  private readonly forget: () => void;
  readonly lockPath: BStr;
  private constructor(
    private readonly ctx: Context,
    readonly path: BStr,
    private fd: number,
  ) {
    this.lockPath = path + ".lock";
    this.forget = ctx.onExit(() => this.rollback());
  }

  /** Take the lock, waiting up to `timeoutMs` for another holder. */
  static take(ctx: Context, path: BStr, opts: { timeoutMs?: number; shown?: BStr; mode?: number } = {}): LockFile {
    const until = ctx.platform.now() + (opts.timeoutMs ?? 0);
    let wait = 1;
    for (;;) {
      try {
        return new LockFile(ctx, path, ctx.fs.open(path + ".lock", "wx", opts.mode ?? 0o666));
      } catch (e) {
        if (isErrno(e, "EEXIST") && ctx.platform.now() < until) {
          ctx.platform.sleep(Math.min(wait, 100));
          wait *= 2;
          continue;
        }
        throw new GitError("LOCKED", lockMessage(opts.shown ?? path, e), { cause: e });
      }
    }
  }

  write(data: Uint8Array | BStr): void {
    this.ctx.fs.write(this.fd, typeof data === "string" ? unbin(data) : data);
  }
  sync(): void {
    this.ctx.fs.fsync(this.fd);
  }
  closeFile(): void {
    if (this.fd >= 0) this.ctx.fs.close(this.fd);
    this.fd = -1;
  }
  commit(path = this.path): void {
    if (this.done) return;
    this.closeFile();
    this.ctx.fs.rename(this.lockPath, path);
    this.done = true;
    this.forget();
  }
  rollback(): void {
    if (this.done) return;
    this.done = true;
    this.closeFile();
    removeFile(this.ctx.fs, this.lockPath);
    this.forget();
  }
  [Symbol.dispose](): void {
    this.rollback();
  }
}
