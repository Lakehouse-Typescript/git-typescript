import type { IndexEntry } from "../index/entry.js";
import { S_IFGITLINK, S_IFMT, S_IFREG } from "../platform/types.js";
import type { BStr } from "../util/bytes.js";
import { Progress } from "../util/progress.js";
import type { SmudgeMeta } from "./convert.js";
import { LateFiles } from "./late.js";
import { runWorkers, workerCount, type WorkerJob } from "./workers.js";
import type { WorkTree } from "./worktree.js";

export interface WriterOptions {
  /** What the entries belong to, for filters that ask. */
  origin?: SmudgeMeta;
  /** Told about every file. */
  progress?: Progress | null;
  /** Show how waiting for filters goes. */
  showLate?: boolean;
}

/** Writes many entries to the work tree. Files may come from worker processes or late from a filter: they are all there after `finish`. */
export class EntryWriter {
  /** Entries that made it. */
  written = 0;
  /** A filter did not hand in what it promised. */
  lost = false;
  private failed = false;
  private done = 0;
  private readonly late = new LateFiles();
  private readonly waiting = new Map<BStr, IndexEntry>();
  private readonly jobs: WorkerJob[] = [];
  private readonly workers: number;

  constructor(
    private readonly wt: WorkTree,
    private readonly o: WriterOptions = {},
  ) {
    this.workers = workerCount(wt.repo);
  }

  /** Get what a partial clone lacks for these in one go. */
  prepare(entries: readonly IndexEntry[]): void {
    const { repo } = this.wt;
    if (repo.partial) repo.prefetch(entries.filter((e) => (e.mode & S_IFMT) !== S_IFGITLINK).map((e) => e.oid));
  }
  add(e: IndexEntry): void {
    const before = this.jobs.length + this.late.count;
    const ok = this.wt.checkout(e, { force: true, meta: this.o.origin, late: this.late, ...(this.workers > 1 ? { handOver: this.handOver } : {}) });
    if (this.jobs.length + this.late.count > before) this.waiting.set(e.path, e);
    else this.settle(ok);
  }
  /** Count something that is not written here as progress. */
  step(): void {
    this.o.progress?.update(++this.done);
  }

  private readonly handOver = (e: IndexEntry, abs: BStr): boolean => {
    if ((e.mode & S_IFMT) !== S_IFREG) return false;
    const plan = this.wt.writeConverter().planWithoutFilter(e.path);
    if (!plan) return false;
    this.jobs.push({ entry: e, abs, plan });
    return true;
  };

  private settle(ok: boolean): void {
    if (ok) this.written++;
    else this.failed = true;
    this.step();
  }

  /** Whether everything went well. */
  finish(): boolean {
    this.runJobs();
    this.collect();
    this.o.progress?.stop();
    return !this.failed && !this.lost;
  }

  private runJobs(): void {
    const { jobs, wt } = this;
    if (!jobs.length) return;
    const few = Math.max(2, wt.repo.config.int("checkout.thresholdforparallelism", 100));
    const again = jobs.length < few ? jobs.map((j) => j.entry) : runWorkers(wt, jobs, this.workers, (ok) => this.settle(ok));
    // What the workers found taken is done over in the usual way, which clears the place.
    for (const e of again) this.settle(wt.checkout(e, { force: true, meta: this.o.origin }));
  }

  private collect(): void {
    const { late, wt, waiting } = this;
    const { ctx } = wt.repo;
    const total = late.count;
    if (total === 0) return;
    late.collecting = true;
    const progress = this.o.showLate ? Progress.delayed(ctx, "Filtering content", total) : null;
    const missing: BStr[] = [];
    let bytes = 0;
    let got = 0;
    while (late.byFilter.size) {
      for (const [filter, paths] of late.byFilter) {
        const ready = new Set(wt.writeConverter().readyFiles(filter));
        let give = ready.size === 0;
        for (const path of ready) {
          if (paths.has(path)) continue;
          ctx.error(`external filter '${filter}' signaled that '${path}' is now available although it has not been delayed earlier`);
          this.lost = give = true;
        }
        for (const path of paths) {
          if (!ready.has(path)) continue;
          paths.delete(path);
          const e = waiting.get(path)!;
          const ok = wt.checkout(e, { force: true, meta: this.o.origin, late });
          this.settle(ok);
          if (ok) progress?.update(++got, (bytes += e.size));
        }
        if (!give) continue;
        missing.push(...paths);
        late.byFilter.delete(filter);
      }
    }
    progress?.stop();
    for (const path of missing) ctx.error(`'${path}' was not filtered properly`);
    if (missing.length) this.lost = true;
  }
}
