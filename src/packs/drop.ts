import type { Oid } from "../objects/hash.js";
import { Index } from "../index/index.js";
import type { Repository } from "../repository.js";
import { fatal } from "../util/errors.js";
import { repoState } from "../worktree/status.js";

/** Large files of a partial clone that its remote can bring back at any time. */
export function droppable(repo: Repository, limit: number): Set<Oid> {
  if (!repo.partial) throw fatal("--drop-filtered requires a promisor remote");
  const { odb, bare } = repo;
  if (!bare) {
    const s = repoState(repo);
    if (s.merging || s.rebasing || s.interactiveRebase || s.applying || s.bisecting || s.cherryPick !== null || s.revert !== null) {
      throw fatal("--drop-filtered cannot be used while another operation (merge, rebase, am, cherry-pick, revert, or bisect) is in progress");
    }
  }
  const out = new Set<Oid>();
  for (const pack of odb.packs()) {
    if (!pack.has("promisor")) continue;
    for (let i = 0; i < pack.count; i++) {
      const { type, size } = pack.typeAndSize(pack.index.offsetAt(i));
      if (type === "blob" && size >= limit) out.add(pack.index.oidAt(i));
    }
  }
  if (!bare) {
    for (const e of Index.read(repo, repo.indexPath).entries) {
      if (out.has(e.oid)) throw fatal(`cannot drop '${e.path}' (${e.oid}): it is referenced by the current index`);
    }
  }
  return out;
}
