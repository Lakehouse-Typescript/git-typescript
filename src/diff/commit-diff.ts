import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { refuseCombined, showCombined } from "./combined.js";
import { diffTrees } from "./compare.js";
import { diffcore } from "./diffcore.js";
import type { DiffOptions } from "./options.js";
import type { DiffPair } from "./types.js";
import { remerge, withRemarks, type Remarks } from "./remerge.js";
import { showDiff, type ShowContext } from "./output.js";

/** How commits with several parents are shown. */
export type MergeStyle = "off" | "separate" | "first-parent" | "combined" | "dense" | "remerge";

export interface CommitDiffOptions {
  merges: MergeStyle;
  /** Show a commit without parents as adding everything. */
  root: boolean;
  allPaths: boolean;
  /** Print the header of commits without changes too. */
  always: boolean;
  /** Prints what comes before the changes; `parent` when a merge is shown against each parent. False if that was nothing, which must not be when `needed`. */
  header: (parent: Oid | null, needed?: boolean, changesFollow?: boolean) => boolean | void;
  /** Compares two trees in another way than usual. */
  compare?: (from: Oid | null, to: Oid, parent: Oid | null) => DiffPair[];
}

/** The changes a commit makes. Returns whether anything was printed. */
export function showCommitDiff(repo: Repository, commit: Oid, parents: readonly Oid[], opts: DiffOptions, cx: ShowContext, o: CommitDiffOptions): boolean {
  const tree = repo.node(commit).tree;
  let shown = false;
  const against = (from: Oid | null, parent: Oid | null, remarks?: Remarks): void => {
    const { found } = opts;
    const before = opts.byContents && found.changes;
    const pairs = diffcore(o.compare?.(from, tree, parent ?? parents[0] ?? null) ?? diffTrees(repo, from, tree, opts), opts, cx);
    const patches = remarks && withRemarks(pairs, remarks, opts);
    if ((patches ?? pairs).length > 0) {
      shown = o.header(parent) !== false;
      showDiff(pairs, opts, { ...cx, patches });
    }
    // The last commit decides, but where some changes do not count any commit does.
    found.changes = before || (opts.byContents ? found.changes : pairs.length > 0);
  };
  if (parents.length === 0) {
    if (o.root) against(null, null);
  } else if (parents.length === 1 || o.merges === "first-parent") against(repo.node(parents[0]!).tree, null);
  else if (o.merges === "separate") for (const p of parents) against(repo.node(p).tree, p);
  else if (o.merges === "remerge") {
    if (parents.length > 2) {
      o.header(null, true, false);
      cx.out.write("diff: warning: Skipping remerge-diff for octopus merges.\n");
      return true;
    }
    const again = remerge(repo, parents[0]!, parents[1]!);
    against(again.tree, null, again.remarks);
  } else if (o.merges !== "off") {
    refuseCombined(opts);
    shown = o.header(null) !== false;
    showCombined(repo, parents.map((p) => repo.node(p).tree), tree, opts, { ...cx, dense: o.merges === "dense", allPaths: o.allPaths });
  }
  if (shown || !o.always) return shown;
  o.header(null, true);
  return true;
}
