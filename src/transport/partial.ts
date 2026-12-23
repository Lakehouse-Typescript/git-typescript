import type { Repository } from "../repository.js";
import { filterText, parseFilter } from "../revision/filter.js";
import type { BStr } from "../util/bytes.js";
import { GitError } from "../util/errors.js";
import { promisorRemotes } from "./lazy-fetch.js";

/** The filter to fetch with from a remote that promises to have what it leaves out. */
export function remoteFilter(repo: Repository, remote: BStr): BStr | undefined {
  if (!promisorRemotes(repo).includes(remote)) return undefined;
  const v = repo.config.get(`remote.${remote}.partialclonefilter`);
  if (!v) return undefined;
  try {
    return filterText(parseFilter(v, { auto: true }));
  } catch (e) {
    if (e instanceof GitError) return undefined;
    throw e;
  }
}

/** From now on objects may be missing here because `remote` has them. */
export function makePartial(repo: Repository, remote: BStr, filter: BStr): void {
  const f = repo.configFile;
  const known = promisorRemotes(repo).includes(remote) && (repo.config.bool(`remote.${remote}.promisor`) !== false || repo.config.get("extensions.partialclone") === remote);
  if (!known) {
    if ((repo.config.int("core.repositoryformatversion") ?? 0) < 1) f.set("core.repositoryformatversion", "1");
    f.set(`remote.${remote}.promisor`, "true");
  }
  if (repo.config.get(`remote.${remote}.partialclonefilter`) === null) f.set(`remote.${remote}.partialclonefilter`, filter);
  repo.reloadConfig();
}
