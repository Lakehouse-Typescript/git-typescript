import type { Index } from "../index/index.js";
import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { pending } from "../util/pending.js";
import type { WorkTree } from "./worktree.js";

/** Reading trees into the index and bringing the files along. */

export interface UnpackOptions {
  /** One tree: reset to it. Two: move from the first to the second. Three or more: merge, last two being ours and theirs. */
  trees: readonly (Oid | null)[];
  /** Compare with the index instead of replacing it. */
  merge?: boolean;
  /** Write and remove files. */
  update?: boolean;
  /** Throw away local changes; "untracked" also overwrites files git does not know. */
  reset?: false | "tracked" | "untracked";
  /** Leave the files alone and do not look at them. */
  indexOnly?: boolean;
  /** Resolve more three-way cases without help. */
  aggressive?: boolean;
  /** Keep unmerged entries out of the way of the operation's own checks. */
  skipUnmerged?: boolean;
  /** Read the tree under this directory (with trailing slash). */
  prefix?: BStr;
  quiet?: boolean;
  dryRun?: boolean;
  /** Command named in "would be overwritten by <command>" messages. */
  command?: string;
}
export interface UnpackFailure {
  kind: "overwrite" | "directory" | "untracked-overwritten" | "untracked-removed" | "submodule" | "bind" | "sparse";
  paths: BStr[];
}
export type UnpackResult = { ok: true } | { ok: false; failures: UnpackFailure[] };

/** Changes `ix` in memory (the caller writes it) and, with `update`, the files. Nothing changes on failure. */
export function unpackTrees(_repo: Repository, _ix: Index, _wt: WorkTree | null, _o: UnpackOptions): UnpackResult {
  return pending("reading trees into the index");
}
/** The messages git prints for refused operations. */
export function reportFailures(_repo: Repository, _failures: readonly UnpackFailure[], _command: string): void {
  pending("reading trees into the index");
}
