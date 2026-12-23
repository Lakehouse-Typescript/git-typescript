import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { showCombined } from "./combined.js";
import { diffTrees } from "./compare.js";
import { diffcore } from "./diffcore.js";
import type { DiffOptions } from "./options.js";
import { showDiff, type ShowContext } from "./output.js";

/** How commits with several parents are shown. */
export type MergeStyle = "off" | "separate" | "first-parent" | "combined" | "dense";

export interface CommitDiffOptions {
  merges: MergeStyle;
  /** Show a commit without parents as adding everything. */
  root: boolean;
  allPaths: boolean;
  /** Print the header of commits without changes too. */
  always: boolean;
  /** Prints what comes before the changes; `parent` when a merge is shown against each parent. */
  header: (parent: Oid | null) => void;
}

/** The changes a commit makes. Returns whether anything was printed. */
export function showCommitDiff(repo: Repository, commit: Oid, parents: readonly Oid[], opts: DiffOptions, cx: ShowContext, o: CommitDiffOptions): boolean {
  const tree = repo.node(commit).tree;
  let shown = false;
  const against = (from: Oid | null, parent: Oid | null): void => {
    const pairs = diffcore(diffTrees(repo, from, tree, opts), opts, cx);
    if (pairs.length === 0 && !o.always) return;
    o.header(parent);
    shown = true;
    showDiff(pairs, opts, cx);
  };
  if (parents.length === 0) {
    if (o.root) against(null, null);
  } else if (parents.length === 1 || o.merges === "first-parent") against(repo.node(parents[0]!).tree, null);
  else if (o.merges === "separate") for (const p of parents) against(repo.node(p).tree, p);
  else if (o.merges !== "off") {
    const first = (): void => {
      o.header(null);
      shown = true;
    };
    showCombined(repo, parents.map((p) => repo.node(p).tree), tree, opts, { ...cx, dense: o.merges === "dense", allPaths: o.allPaths, before: first });
  }
  if (!shown && o.always) {
    o.header(null);
    shown = true;
  }
  return shown;
}
