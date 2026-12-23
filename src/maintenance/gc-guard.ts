import { reportFailure } from "../cli/run.js";
import type { Repository } from "../repository.js";
import { bin, type BStr } from "../util/bytes.js";
import { parseExpiry } from "../util/date.js";
import { GitError, strerror } from "../util/errors.js";
import { readText, removeFile } from "../util/fsutil.js";
import { FdOutput } from "../util/io.js";
import { LockFile } from "../util/lock.js";

/** What keeps several collections from getting in each other's way, and what failures in the background leave behind. */

export interface Holder {
  host: BStr;
  pid: number;
}

/** Nothing takes that long, so the process must have died. */
const LONGEST = 12 * 3600;

/** Note that we are at work, until `release` or our end. The one that is working already comes back instead. */
export function claimGc(repo: Repository, force: boolean): Holder | { release: () => void } {
  const { ctx } = repo;
  const { platform } = ctx;
  const path = repo.gitPath("gc.pid");
  const lock = LockFile.take(ctx, path);
  const other = force ? null : runningGc(repo, path);
  if (other) {
    lock.rollback();
    return other;
  }
  lock.write(`${platform.pid()} ${platform.hostname()}`);
  lock.commit();
  const release = (): void => {
    forget();
    removeFile(ctx.fs, path);
  };
  const forget = ctx.onExit(release);
  return { release };
}

function runningGc({ ctx }: Repository, path: BStr): Holder | null {
  const { fs, platform } = ctx;
  const st = fs.stat(path);
  if (!st || platform.now() / 1000 - st.mtimeSec > LONGEST) return null;
  const m = /^\s*(\d+) (\S+)/.exec(readText(fs, path) ?? "");
  if (!m) return null;
  const holder = { pid: Number(m[1]), host: m[2]! };
  if (holder.host === platform.hostname() && platform.isRunning && !platform.isRunning(holder.pid)) return null;
  return holder;
}

/** Whether to leave things alone, because the last run in the background found something that a person has to look at. */
export function lastRunFailed(repo: Repository, expiry: BStr): boolean {
  const { ctx } = repo;
  const path = repo.gitPath("gc.log");
  const st = ctx.fs.stat(path);
  if (!st || st.mtimeSec < parseExpiry(expiry, ctx.clock)!) return false;
  let text: BStr;
  try {
    text = bin(ctx.fs.readFile(path));
  } catch (e) {
    ctx.err(`fatal: cannot read '${repo.show(path)}': ${strerror(e)}\n`);
    return true;
  }
  if (!text) return false;
  ctx.warning(`The last gc run reported the following. Please correct the root cause\nand remove ${repo.show(path)}\nAutomatic cleanup will not be performed until the file is removed.\n\n${text}`);
  return true;
}

export const forgetLastRun = (repo: Repository): void => void removeFile(repo.ctx.fs, repo.gitPath("gc.log"));

/** Run something whose messages are kept for the next time. When someone else is at it, nothing happens. */
export async function logged(repo: Repository, work: () => Promise<void>): Promise<void> {
  const { ctx } = repo;
  const path = repo.gitPath("gc.log");
  let lock: LockFile;
  try {
    lock = LockFile.take(ctx, path);
  } catch (e) {
    if (e instanceof GitError && e.code === "LOCKED") return;
    throw e;
  }
  const fd = ctx.fs.open(lock.lockPath, "a");
  const usual = ctx.stderr;
  ctx.stderr = new FdOutput(ctx.fs, fd, false, true);
  try {
    await work();
  } catch (e) {
    reportFailure(ctx, e);
  } finally {
    ctx.stderr = usual;
    ctx.fs.close(fd);
    if (ctx.fs.stat(lock.lockPath)?.size) lock.commit();
    else lock.rollback();
  }
}
