import { isGitlink } from "../platform/types.js";
import type { Repository } from "../repository.js";
import { fatal } from "../util/errors.js";
import { WorkTree } from "./worktree.js";

/** Changes that are in no commit yet: in the files, and in the index. Submodules do not count. */
export function uncommittedChanges(repo: Repository): { files: boolean; index: boolean } {
  const head = repo.refs.oid("HEAD");
  if (head === null) throw fatal("Needed a single revision", "REVISION_NOT_FOUND");
  const ix = repo.readIndex();
  const wt = new WorkTree(repo, () => ix);
  wt.refresh(ix);
  if (ix.entries.length) ix.tryWrite();
  return {
    files: ix.entries.some((e) => e.stage !== 0 || (!isGitlink(e.mode) && !wt.isKnown(ix, e) && wt.isModified(ix, e))),
    index: ix.unmerged() || ix.writeTree({ dryRun: true, missingOk: true }) !== repo.peelTo(head, "tree"),
  };
}
