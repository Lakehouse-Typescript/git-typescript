import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import { conflictStyle } from "../merge/options.js";
import { Rerere, rerereEnabled, rerereGc, runRerere } from "../merge/rerere.js";
import { fatal } from "../util/errors.js";
import { Pathspec } from "../worktree/pathspec.js";

export function rerere(c: Invocation): number {
  const { ctx, repo } = c;
  let autoupdate: boolean | null = null;
  let skipLocked = false;
  const p = new Options(ctx, ["git rerere [clear | forget <pathspec>... | diff | status | remaining | gc]"])
    .bool("rerere-autoupdate", "register clean resolutions in index", (v) => (autoupdate = v))
    .bool("skip-locked", "skip gc while another process holds the lock", (v) => (skipLocked = v), { hidden: true });
  const [verb, ...rest] = p.parse(c.args);
  conflictStyle(repo.config);
  if (rerereEnabled(repo)) repo.config.bool("rerere.autoupdate");
  if (skipLocked && verb !== "gc") throw fatal("the option '--skip-locked' requires 'gc'");
  switch (verb) {
    case undefined:
      runRerere(repo, autoupdate);
      return 0;
    case "forget": {
      if (rest.length === 0) ctx.warning("'git rerere forget' without paths is deprecated");
      const spec = Pathspec.parse(repo, rest, { preferCwd: true });
      const r = Rerere.open(repo, true);
      r?.forget(repo.readIndex(), spec);
      r?.save();
      return 0;
    }
    case "clear":
      Rerere.open(repo, true)?.clear();
      return 0;
    case "gc":
      rerereGc(repo, skipLocked);
      return 0;
    case "status":
    case "remaining":
    case "diff": {
      if (!rerereEnabled(repo)) return 0;
      const r = Rerere.open(repo, false)!;
      if (verb === "diff") for (const path of r.paths) ctx.out(r.diff(path));
      else for (const path of verb === "status" ? r.paths : r.remaining(repo.readIndex())) ctx.out(`${path}\n`);
      return 0;
    }
    default:
      throw p.usageError();
  }
}
