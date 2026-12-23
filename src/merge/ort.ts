import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { pending } from "../util/pending.js";
import type { Merge3Options } from "./merge3.js";

export interface TreeMergeOptions {
  labels: { ours: BStr; theirs: BStr; base?: BStr };
  favor?: Merge3Options["favor"];
  xdiff?: Merge3Options;
  detectRenames?: boolean;
  renameScore?: number;
  renameLimit?: number;
  directoryRenames?: "none" | "conflict" | "apply";
  /** -Xsubtree. */
  subtree?: BStr | null;
}
export interface ConflictStage {
  path: BStr;
  stage: 1 | 2 | 3;
  mode: number;
  oid: Oid;
}
export interface MergeMessage {
  type: BStr;
  paths: BStr[];
  text: BStr;
}
export interface TreeMergeResult {
  clean: boolean;
  /** Result tree; conflicted files hold markers. */
  tree: Oid;
  conflicts: ConflictStage[];
  messages: MergeMessage[];
}
/** Merge trees without touching the index or files. `base` null merges unrelated histories. */
export function mergeTrees(_repo: Repository, _base: Oid | null, _ours: Oid, _theirs: Oid, _o: TreeMergeOptions): TreeMergeResult {
  return pending("tree merge");
}
/** Merge commits, combining several merge bases into one first. */
export function mergeCommits(_repo: Repository, _bases: readonly Oid[], _ours: Oid, _theirs: Oid, _o: TreeMergeOptions): TreeMergeResult {
  return pending("tree merge");
}
