import { install } from "../cli/install.js";
import type { IndexEntry } from "../index/entry.js";
import type { SyncPipe } from "../platform/types.js";
import type { Repository } from "../repository.js";
import { bin, unbin, type BStr } from "../util/bytes.js";
import { GitError, isErrno, strerror } from "../util/errors.js";
import type { Plan } from "./convert.js";
import type { WorkTree } from "./worktree.js";

/** Writing many files with several processes. A worker gets one line of JSON for each file and answers with one letter. */

export interface WorkerJob {
  entry: IndexEntry;
  abs: BStr;
  /** How the content has to be converted; workers do not look for attributes. */
  plan: Plan;
}
/** One line for a worker. */
interface WorkOrder {
  path: BStr;
  mode: number;
  oid: string;
  plan: Plan;
}
const DONE = "+";
/** Something else has taken the place meanwhile. */
const TAKEN = "=";
const FAILED = "-";

/** How many processes the configuration asks for; 1 is only this one. */
export function workerCount(repo: Repository): number {
  const { ctx, config } = repo;
  const n = config.int("checkout.workers", 1);
  if (!ctx.canSpawn || install.execPath === "") return 1;
  return n < 1 ? ctx.platform.cpus() : n;
}

/** Have the files written, `report` how each went, and return the entries whose place was taken. */
export function runWorkers(wt: WorkTree, jobs: readonly WorkerJob[], count: number, report: (ok: boolean) => void): IndexEntry[] {
  const { repo } = wt;
  const { ctx } = repo;
  const n = Math.min(count, jobs.length);
  const argv = ["checkout--worker"];
  const env = { ...ctx.env, GIT_DIR: repo.gitDir, GIT_WORK_TREE: wt.root };
  const teams: { pipe: SyncPipe; jobs: readonly WorkerJob[]; ended: () => void }[] = [];
  ctx.stdout.flush();
  ctx.stderr.flush();
  for (let i = 0; i < n; i++) {
    const trace = ctx.trace.child(argv, { git: true });
    const pipe = ctx.platform.processes!.openPipe([`${install.execPath}/git`, ...argv], { cwd: wt.root, env, ...(ctx.stderr.fd !== null ? { stderr: { fd: ctx.stderr.fd } } : {}) });
    teams.push({ pipe, jobs: jobs.slice(Math.floor((jobs.length * i) / n), Math.floor((jobs.length * (i + 1)) / n)), ended: () => trace.exit(pipe.pid, 0) });
  }
  for (const { pipe, jobs } of teams) {
    let text = "";
    for (const { entry: e, plan } of jobs) text += JSON.stringify({ path: e.path, mode: e.mode, oid: e.oid, plan } satisfies WorkOrder) + "\n";
    try {
      pipe.write(unbin(text));
    } catch {
      // It is gone; its files are written here then.
    }
    pipe.end();
  }
  const again: IndexEntry[] = [];
  for (const { pipe, jobs, ended } of teams) {
    for (const { entry, abs } of jobs) {
      const answer = bin(pipe.read(1));
      if (answer === DONE) wt.noteWritten(entry, abs);
      if (answer === DONE || answer === FAILED) report(answer === DONE);
      else again.push(entry);
    }
    ended();
  }
  return again;
}

/** The worker's side: write one file and tell how it went. */
export function carryOut(wt: WorkTree, line: BStr): string {
  const { path, mode, oid, plan } = JSON.parse(line) as WorkOrder;
  const { ctx, odb } = wt.repo;
  const taken = (what: string): string => {
    ctx.trace.data("pcheckout", `collision/${what}`, path);
    return TAKEN;
  };
  const blob = odb.tryRead(oid);
  if (blob?.type !== "blob") {
    ctx.error(`unable to read sha1 file of ${path} (${oid})`);
    return FAILED;
  }
  if (wt.behindSymlink(path)) return taken("dirname");
  try {
    wt.createFile(wt.abs(path), mode, wt.converter().apply(path, blob.data, plan));
  } catch (e) {
    if (isErrno(e, "EEXIST", "EISDIR")) return taken("basename");
    if (isErrno(e, "ENOENT", "ENOTDIR")) return taken("dirname");
    if (e instanceof GitError) throw e;
    ctx.error(`unable to create file ${path}: ${strerror(e)}`);
    return FAILED;
  }
  return DONE;
}
