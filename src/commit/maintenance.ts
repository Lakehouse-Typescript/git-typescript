import { addConfigParameter } from "../cli/main.js";
import type { Repository } from "../repository.js";
import { innerGit } from "../transport/inner.js";
import type { BStr } from "../util/bytes.js";
import type { Output } from "../util/io.js";

export interface MaintenanceRun {
  stderr?: Output;
  /** Configuration for this run only. */
  settings?: Record<string, BStr>;
}

/** Start `git maintenance` after a command that added objects, unless that is switched off. */
export async function autoMaintenance(repo: Repository, quiet: boolean, o: MaintenanceRun = {}): Promise<void> {
  const { config } = repo;
  if (!(config.bool("maintenance.auto") ?? (config.int("gc.auto") ?? 1) > 0)) return;
  const detach = config.bool("maintenance.autodetach") ?? config.bool("gc.autodetach") ?? repo.ctx.envBool("GIT_TEST_MAINT_AUTO_DETACH", true);
  const ctx = repo.ctx.derive({ env: { ...repo.ctx.env } });
  for (const [k, v] of Object.entries(o.settings ?? {})) addConfigParameter(ctx, k, v);
  await innerGit(ctx, ["maintenance", "run", "--auto", quiet ? "--quiet" : "--no-quiet", detach ? "--detach" : "--no-detach"], { stdout: "ignore", stderr: o.stderr ?? "inherit" });
}

/** Environment for commands whose own automatic maintenance would come too early. */
export function deferMaintenance(env: Readonly<Record<string, BStr | undefined>>): Record<string, BStr> {
  const params = env["GIT_CONFIG_PARAMETERS"];
  return { GIT_CONFIG_PARAMETERS: `${params ? `${params} ` : ""}'maintenance.auto'='false'` };
}
