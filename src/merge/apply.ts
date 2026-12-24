import { makeEntry, type Index } from "../index/index.js";
import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { DiffOptions } from "../diff/options.js";
import { diffTreeIndex } from "../diff/compare.js";
import type { BStr } from "../util/bytes.js";
import { reportFailures, unpackTrees } from "../worktree/unpack.js";
import type { WorkTree } from "../worktree/worktree.js";
import type { TreeMergeResult } from "./ort.js";
import { adviseSubmodules } from "./submodule.js";

/** Bringing the outcome of a merge of trees into the index and the files. */

/** Paths whose index entry differs from a tree. */
export function stagedPaths(repo: Repository, ix: Index, tree: Oid | null): BStr[] {
  const o = new DiffOptions(repo);
  o.recursive = true;
  return diffTreeIndex(repo, tree, ix, null, o, { cached: true }).map((p) => (p.two.mode ? p.two.path : p.one.path));
}

export function refuseStaged(repo: Repository, paths: readonly BStr[]): void {
  repo.ctx.error(`Your local changes to the following files would be overwritten by merge:\n  ${paths.join(" ")}`, "WOULD_OVERWRITE");
}

/**
 * Move index and files from the tree `head` to the merged one, leaving the
 * stages of conflicts in the index. The caller writes the index. False, with
 * nothing changed, when local changes are in the way of `command`.
 */
export function applyTreeMerge(repo: Repository, ix: Index, wt: WorkTree, head: Oid, r: TreeMergeResult, command: string): boolean {
  const u = unpackTrees(repo, ix, wt, { trees: [head, r.tree], merge: true, update: true, command });
  if (!u.ok) {
    reportFailures(repo, u.failures, command);
    return false;
  }
  ix.clearUndo();
  recordConflicts(ix, wt, r);
  return true;
}

function recordConflicts(ix: Index, wt: WorkTree, r: TreeMergeResult): void {
  if (!r.conflicts.length) return;
  const paths = new Set(r.conflicts.map((c) => c.path));
  for (const path of paths) {
    const e = ix.get(path);
    // Files outside the sparse checkout are needed to settle their conflicts.
    if (e?.skipWorktree) wt.checkout(e, { force: true });
  }
  const rest = ix.rows.filter((e) => !paths.has(e.path));
  ix.replaceAll([...rest, ...r.conflicts.map((c) => makeEntry(c.path, c.mode, c.oid, c.stage))]);
}

/** Print what the merge had to say, sorted by path. */
export function printMergeMessages(repo: Repository, r: TreeMergeResult): void {
  const { ctx } = repo;
  ctx.out(r.messages.map((m) => m.text + "\n").join(""));
  // What follows on standard error comes after it.
  ctx.stdout.flush();
  adviseSubmodules(repo, r.submodules);
  if (r.limitNeeded) {
    ctx.warning("exhaustive rename detection was skipped due to too many files.");
    ctx.warning(`you may want to set your merge.renameLimit variable to at least ${r.limitNeeded} and retry the command.`);
  }
}
