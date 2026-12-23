import type { DiffPair } from "../diff/types.js";
import type { Index } from "../index/index.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { pending } from "../util/pending.js";
import type { SubmoduleIgnore } from "../diff/options.js";
import type { Pathspec } from "./pathspec.js";
import type { WorkTree } from "./worktree.js";

export interface StatusOptions {
  untracked?: "no" | "normal" | "all";
  ignored?: "no" | "traditional" | "matching";
  ignoreSubmodules?: SubmoduleIgnore | null;
  renames?: boolean;
  pathspec?: Pathspec | null;
}
export interface StatusResult {
  /** HEAD against the index. */
  staged: DiffPair[];
  /** The index against the files. */
  unstaged: DiffPair[];
  /** Paths with several stages, with the stages present as bits 1, 2, 4. */
  unmerged: Map<BStr, number>;
  untracked: BStr[];
  ignored: BStr[];
}
export function collectStatus(_repo: Repository, _ix: Index, _wt: WorkTree, _o: StatusOptions = {}): StatusResult {
  return pending("status");
}
/** Which operation is under way: merge, rebase, cherry-pick, revert, bisect, am. */
export interface RepoState {
  merging: boolean;
  rebasing: boolean;
  interactiveRebase: boolean;
  applying: boolean;
  cherryPick: BStr | null;
  revert: BStr | null;
  bisecting: boolean;
  /** Branch being rebased or bisected, and what it goes onto. */
  branch: BStr | null;
  onto: BStr | null;
}
export function repoState(_repo: Repository): RepoState {
  return pending("status");
}
