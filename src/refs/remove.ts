import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { GitError } from "../util/errors.js";

/** Delete refs, all or none. Says why when it cannot be done and returns false. */
export function deleteTogether(repo: Repository, names: readonly BStr[]): boolean {
  if (names.length === 0) return true;
  const t = repo.refs.transaction();
  for (const n of names) t.delete(n, undefined, { noDeref: true });
  try {
    t.commit();
    return true;
  } catch (e) {
    if (!(e instanceof GitError) || e.code === "HOOK_REJECTED") throw e;
    repo.ctx.error(`could not delete reference${names.length > 1 ? "s" : ` ${names[0]!}`}: ${e.message}`);
    return false;
  }
}
