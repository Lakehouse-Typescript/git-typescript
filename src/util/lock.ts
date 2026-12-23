import type { Context } from "../context.js";
import { unbin, type BStr } from "./bytes.js";
import { GitError, isErrno, strerror } from "./errors.js";
import { exists, readText, removeFile, writeText } from "./fsutil.js";

/** Holds "pid <number>" of the process that has the lock, if that wants to be known. */
const signature = (path: BStr): BStr => `${path}~pid.lock`;

/** What we know about the process that is in our way. */
function holder(ctx: Context, path: BStr, shown: BStr): string {
  const { platform } = ctx;
  const text = readText(ctx.fs, signature(path)) || null;
  const pid = Number(/^pid ([1-9]\d*)\n*$/.exec(text ?? "")?.[1] ?? 0);
  if (text !== null && !pid) ctx.warning(`malformed lock pid file '${signature(shown)}'`);
  if (!pid || !platform.isRunning) return "Another git process seems to be running in this repository, or the lock file may be stale";
  return platform.isRunning(pid)
    ? `Lock may be held by process ${pid}; if no git process is running, the lock file may be stale (PIDs can be reused)`
    : `Lock was held by process ${pid}, which is no longer running; the lock file appears to be stale`;
}

/** `<path>.lock`, which becomes `path` on commit and disappears on rollback. */
export class LockFile {
  private done = false;
  /** Comes with a file that names our process. */
  private signed = false;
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

  /** Carry on with a lock that another process took for us and left in place. */
  static adopt(ctx: Context, path: BStr): LockFile {
    const lock = new LockFile(ctx, path, ctx.fs.open(path + ".lock", "r+"));
    lock.signed = exists(ctx.fs, signature(path));
    return lock;
  }

  /** Take the lock, waiting up to `timeoutMs` for another holder. */
  static take(ctx: Context, path: BStr, opts: { timeoutMs?: number; shown?: BStr; mode?: number } = {}): LockFile {
    const signed = ctx.signLocks?.() ?? false;
    const until = ctx.platform.now() + (opts.timeoutMs ?? 0);
    let wait = 1;
    for (;;) {
      try {
        const lock = new LockFile(ctx, path, ctx.fs.open(path + ".lock", "wx", opts.mode ?? 0o666));
        if (signed) writeText(ctx.fs, signature(path), `pid ${ctx.platform.pid()}\n`);
        lock.signed = signed;
        return lock;
      } catch (e) {
        if (isErrno(e, "EEXIST") && ctx.platform.now() < until) {
          ctx.platform.sleep(Math.min(wait, 100));
          wait *= 2;
          continue;
        }
        const shown = opts.shown ?? path;
        const why = `Unable to create '${shown}.lock': ${strerror(e)}`;
        throw new GitError("LOCKED", isErrno(e, "EEXIST") ? `${why}.\n\n${holder(ctx, path, shown)}` : why, { cause: e });
      }
    }
  }

  /** Goes on after closeFile(), too. */
  write(data: Uint8Array | BStr): void {
    if (this.fd < 0) this.fd = this.ctx.fs.open(this.lockPath, "a");
    this.ctx.fs.write(this.fd, typeof data === "string" ? unbin(data) : data);
  }
  sync(): void {
    this.ctx.sync(this.fd);
  }
  closeFile(): void {
    if (this.fd < 0) return;
    this.ctx.fs.close(this.fd);
    this.fd = -1;
  }
  commit(path = this.path): void {
    if (this.done) return;
    this.closeFile();
    this.ctx.fs.rename(this.lockPath, path);
    this.release();
  }
  private release(): void {
    this.done = true;
    if (this.signed) removeFile(this.ctx.fs, signature(this.path));
    this.forget();
  }
  /** Leave the lock to a process that adopts it. */
  abandon(): void {
    this.closeFile();
    this.done = true;
    this.forget();
  }
  rollback(): void {
    if (this.done) return;
    this.closeFile();
    removeFile(this.ctx.fs, this.lockPath);
    this.release();
  }
  [Symbol.dispose](): void {
    this.rollback();
  }
}
