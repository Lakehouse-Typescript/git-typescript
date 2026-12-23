import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { pending } from "../util/pending.js";

export interface LinkedWorktree {
  /** Name under $GIT_DIR/worktrees; null for the main one. */
  id: BStr | null;
  path: BStr;
  gitDir: BStr;
  head: Oid | null;
  /** Full ref name when on a branch. */
  branch: BStr | null;
  detached: boolean;
  bare: boolean;
  /** Reason, "" when locked without one. */
  locked: BStr | null;
  prunable: BStr | null;
  current: boolean;
}
/** Every work tree of the repository, the main one first. */
export function listWorktrees(_repo: Repository): LinkedWorktree[] {
  return pending("worktree listing");
}
/** The work tree that has a branch checked out or in the middle of a rebase or bisect. */
export function worktreeUsing(_repo: Repository, _ref: BStr, _o: { ignoreCurrent?: boolean } = {}): LinkedWorktree | null {
  return pending("worktree listing");
}
