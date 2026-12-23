import { canonicalKey } from "../config/config.js";
import { monitorObstacle } from "../fsmonitor/place.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { GitError } from "../util/errors.js";

/** Settings that suit big repositories. */
const RECOMMENDED: readonly [name: BStr, value: BStr][] = [
  ["am.keepCR", "true"],
  ["commitGraph.changedPaths", "true"],
  ["commitGraph.generationVersion", "1"],
  ["core.autoCRLF", "false"],
  ["core.logAllRefUpdates", "true"],
  ["core.safeCRLF", "false"],
  ["credential.https://dev.azure.com.useHttpPath", "true"],
  ["feature.experimental", "false"],
  ["feature.manyFiles", "false"],
  ["fetch.showForcedUpdates", "false"],
  ["fetch.unpackLimit", "1"],
  ["fetch.writeCommitGraph", "false"],
  ["gc.auto", "0"],
  ["gui.GCWarning", "false"],
  ["index.skipHash", "true"],
  ["index.threads", "true"],
  ["index.version", "4"],
  ["merge.renames", "true"],
  ["merge.stat", "false"],
  ["pack.useBitmaps", "false"],
  ["pack.usePathWalk", "true"],
  ["receive.autoGC", "false"],
  ["status.aheadBehind", "false"],
  ["core.untrackedCache", "true"],
];
const PREFETCHED = "refs/prefetch/*";

/** The daemon can watch this work tree. */
export const canMonitor = (repo: Repository): boolean => !!repo.ctx.platform.processes && !!repo.ctx.platform.network?.unixSync && monitorObstacle(repo) === null;

/** Write the recommended settings that are not configured yet. Problems are printed. */
export function configureRepository(repo: Repository): boolean {
  const { ctx, config } = repo;
  const wanted = [...RECOMMENDED];
  if (canMonitor(repo)) wanted.push(["core.fsmonitor", "true"]);
  if (!config.has("log.excludedecoration")) wanted.push(["log.excludeDecoration", PREFETCHED]);
  for (const [name, value] of wanted) {
    if (config.has(canonicalKey(name)!)) continue;
    try {
      repo.configFile.set(name, value, { comment: " # set by scalar" });
    } catch (e) {
      if (!(e instanceof GitError)) throw e;
      ctx.error(e.message);
      ctx.error(`could not configure ${name}=${value}`);
      return false;
    }
  }
  repo.reloadConfig();
  return true;
}
