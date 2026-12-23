import type { Repository } from "../repository.js";
import type { Output } from "../util/io.js";
import { innerGit } from "./inner.js";

/** Offer to tidy up after new objects came in, unless that is switched off. */
export async function autoMaintenance(repo: Repository, o: { quiet: boolean; stderr?: Output }): Promise<void> {
  const { config, ctx } = repo;
  if (!(config.bool("maintenance.auto") ?? (config.int("gc.auto") ?? 1) > 0)) return;
  const detach = config.bool("maintenance.autodetach") ?? config.bool("gc.autodetach") ?? true;
  await innerGit(ctx, ["maintenance", "run", "--auto", o.quiet ? "--quiet" : "--no-quiet", detach ? "--detach" : "--no-detach"], { stdout: "ignore", stderr: o.stderr ?? "inherit" });
}
