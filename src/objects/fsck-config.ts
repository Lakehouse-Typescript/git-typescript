import { expandUser, missingValue } from "../config/config.js";
import type { Repository } from "../repository.js";
import { FsckOptions } from "./fsck.js";

/** Add the severities and skipped objects of `fsck.*` to `out`. Settings `known` refuses are passed over. */
export function fsckSettings(repo: Repository, out: FsckOptions, known: (id: string) => boolean = () => true): FsckOptions {
  const { ctx } = repo;
  for (const e of repo.config.entries) {
    const id = /^fsck\.([^.]+)$/.exec(e.key)?.[1];
    if (id === undefined || !known(id)) continue;
    if (e.value === null) throw missingValue(e);
    if (id === "skiplist") {
      const path = expandUser(e.value, ctx);
      out.loadSkipFile(ctx.fs, ctx.abs(path), path, repo.algo);
    } else out.set(id, e.value);
  }
  return out;
}
