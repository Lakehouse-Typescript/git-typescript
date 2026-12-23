import { runGit } from "../cli/nested.js";
import type { Repository } from "../repository.js";

/** Start `git maintenance` after a command that added objects, if the user has not switched that off. */
export async function autoMaintenance(repo: Repository, quiet: boolean): Promise<void> {
  if (!repo.config.bool("maintenance.auto", true)) return;
  await runGit(repo.ctx, ["maintenance", "run", "--auto", quiet ? "--quiet" : "--no-quiet", "--detach"], { stderr: "ignore" });
}
