import type { Repository } from "../repository.js";
import { danglingWithout, staleRefs } from "../transport/prune-refs.js";
import type { BStr } from "../util/bytes.js";
import { GitError } from "../util/errors.js";
import { fetchRefs, remoteNamed } from "./query.js";

/** Delete our refs for what a remote does not have any more. */
export async function pruneRemote(repo: Repository, name: BStr, o: { dryRun: boolean }): Promise<number> {
  const { ctx } = repo;
  const theirs = await fetchRefs(repo, name);
  const remote = remoteNamed(repo, name);
  const stale = staleRefs(repo, remote.fetchSpecs, theirs);
  if (!stale.length) return 0;
  const dangling = danglingWithout(repo, stale);
  ctx.out(`Pruning ${name}\nURL: ${remote.urls[0] ?? "(no URL)"}\n`);
  const ok = o.dryRun || deleteRefs(repo, stale.map((r) => r.name), "remote: prune");
  for (const r of stale) ctx.out(` * [${o.dryRun ? "would prune" : "pruned"}] ${r.name.replace(/^refs\/(heads|tags|remotes)\//, "")}\n`);
  for (const r of stale) {
    for (const d of dangling) {
      if (d.target === r.name) ctx.out(o.dryRun ? ` ${d.name} will become dangling after ${r.name} is deleted\n` : ` ${d.name} has become dangling after ${r.name} was deleted\n`);
    }
  }
  return ok ? 0 : 1;
}

/** Delete all of them or, after a complaint, none. */
export function deleteRefs(repo: Repository, names: readonly BStr[], message: BStr): boolean {
  const t = repo.refs.transaction();
  for (const n of names) t.delete(n, undefined, { noDeref: true, message });
  try {
    t.commit();
    return true;
  } catch (e) {
    if (!(e instanceof GitError)) throw e;
    repo.ctx.error(`could not delete references: ${e.message}`);
    return false;
  }
}
