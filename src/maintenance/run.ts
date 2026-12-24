import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { GitError } from "../util/errors.js";
import { LockFile } from "../util/lock.js";
import { continueInBackground } from "./background.js";
import { mayRunUnasked } from "./gc.js";
import type { GcSettings } from "./settings.js";
import { Upkeep, type Task } from "./tasks.js";

export interface MaintenanceOptions {
  auto: boolean;
  quiet: boolean;
  detach: boolean;
  /** We are the part that outlives a run with `detach`, and hold its lock. */
  background: boolean;
}

/** Do what the tasks are for, one after the other. False when something failed. */
export async function maintain(repo: Repository, settings: GcSettings, tasks: readonly Task[], o: MaintenanceOptions): Promise<boolean> {
  const { ctx } = repo;
  const path = `${repo.objectDir}/maintenance`;
  const u = new Upkeep(repo, settings, o.auto, o.quiet);
  let lock: LockFile;
  if (o.background) lock = LockFile.adopt(ctx, path);
  else {
    try {
      lock = LockFile.take(ctx, path);
    } catch (e) {
      if (!(e instanceof GitError && e.code === "LOCKED")) throw e;
      if (!o.auto && !o.quiet) ctx.warning(`lock file '${repo.show(path)}' exists, skipping maintenance`);
      return true;
    }
  }
  let due = tasks;
  if (o.auto && !o.background) {
    due = tasks.filter((t) => t.needed(u));
    if (due.length && !(await mayRunUnasked(repo))) due = [];
  }
  let ok = o.background || (await phase(u, due, "foreground"));
  if (o.detach) {
    ctx.trace.enter("maintenance", "detach");
    ctx.trace.leave("maintenance", "detach");
    const later = due.filter((t) => t.background);
    if (later.length && continueInBackground(ctx, backgroundArgs(later, o))) {
      lock.abandon();
      return ok;
    }
  }
  ok = (await phase(u, due, "background")) && ok;
  lock.rollback();
  return ok;
}

const backgroundArgs = (tasks: readonly Task[], o: MaintenanceOptions): BStr[] => [
  "maintenance", "run", "--background", ...(o.auto ? ["--auto"] : []), o.quiet ? "--quiet" : "--no-quiet", ...tasks.map((t) => `--task=${t.name}`),
];

async function phase(u: Upkeep, tasks: readonly Task[], which: "foreground" | "background"): Promise<boolean> {
  const { ctx } = u.repo;
  let ok = true;
  for (const t of tasks) {
    const step = t[which];
    if (!step) continue;
    if (!(await ctx.trace.regionAsync(which === "foreground" ? "maintenance foreground" : "maintenance", t.name, () => step(u)))) {
      ctx.error(`task '${t.name}' failed`);
      ok = false;
    }
    u.repo.odb.reset();
    u.repo.resetCommitGraph();
  }
  return ok;
}
