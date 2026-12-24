import type { Repository } from "../repository.js";
import { adviceOn } from "../util/advice.js";
import { ExitError, fatal } from "../util/errors.js";
import type { BStr } from "../util/bytes.js";
import { exists } from "../util/fsutil.js";

/** Refusing to start something while something else is not finished. */

export const RESOLVE_FIRST = "Fix them up in the work tree, and then use 'git add/rm <file>'\nas appropriate to mark resolution and make a commit.";

/** "Merging is not possible because you have unmerged files.", with `paths` listed on standard output. */
export function refuseUnmerged(repo: Repository, doing: "Committing" | "Merging", paths: readonly BStr[] = []): ExitError {
  const { ctx, config } = repo;
  ctx.error(`${doing} is not possible because you have unmerged files.`, doing === "Committing" ? "MERGE_CONFLICT" : "IN_PROGRESS");
  if (adviceOn(ctx, config, "resolveConflict")) ctx.hint(RESOLVE_FIRST);
  ctx.err("fatal: Exiting because of an unresolved conflict.\n");
  for (const p of paths) ctx.out(`U\t${p}\n`);
  return new ExitError(128);
}

/** Fail when a merge or a cherry-pick waits for its commit. */
export function refuseUnfinished(repo: Repository): void {
  const what = exists(repo.ctx.fs, repo.gitPath("MERGE_HEAD")) ? "merge (MERGE_HEAD" : repo.refs.note("CHERRY_PICK_HEAD") ? "cherry-pick (CHERRY_PICK_HEAD" : null;
  if (what === null) return;
  const next = adviceOn(repo.ctx, repo.config, "resolveConflict") ? "\nPlease, commit your changes before you merge." : "";
  throw fatal(`You have not concluded your ${what} exists).${next}`, "IN_PROGRESS");
}
