import { listTree } from "../diff/compare.js";
import { applyToIndex, treeChanges } from "../diff/tree-patch.js";
import { makeEntry, type Index, type IndexEntry } from "../index/index.js";
import { applyTreeMerge, printMergeMessages } from "../merge/apply.js";
import { mergeOptions, mergeVerbosity } from "../merge/options.js";
import { mergeTrees, type TreeMergeOptions } from "../merge/ort.js";
import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { writeText } from "../util/fsutil.js";
import { WorkTree } from "../worktree/worktree.js";
import { lockForStash, refuse, type StashEntry } from "./entry.js";

/** Bringing saved changes back. */

export interface ApplyRequest {
  /** Restore what was staged as staged. */
  index?: boolean;
  quiet?: boolean;
  style?: TreeMergeOptions["style"];
  labels?: { ours?: BStr | null; theirs?: BStr | null; base?: BStr | null };
}
/** applied: all is well. conflicts: files with conflicts are left to sort out. refused: something was in the way of all or some of it. */
export type ApplyOutcome = "applied" | "conflicts" | "refused";

export interface Applied {
  outcome: ApplyOutcome;
  /** It got far enough to be worth a look at the status. */
  showStatus: boolean;
}

/** Merge a stash into index and files. The caller shows the status. */
export function applyStash(repo: Repository, s: StashEntry, o: ApplyRequest = {}): Applied {
  const { ctx } = repo;
  const lock = lockForStash(repo);
  try {
    const ix = repo.readIndex();
    const wt = new WorkTree(repo, () => ix);
    const { unmerged } = wt.refresh(ix);
    if (unmerged.length) {
      ctx.out(unmerged.map((p) => `${p}: needs merge\n`).join(""));
      ctx.error("could not write index");
      return { outcome: "refused", showStatus: false };
    }
    const current = ix.writeTree();
    const staged = o.index ? stagedTree(repo, ix, s, current) : null;
    const before = ix.clone();
    let outcome = mergeIn(repo, ix, wt, s, current, o);
    if (outcome !== "refused") writeHidden(ix, wt, before);
    if (outcome === "applied") settleIndex(repo, ix, before, staged);
    else if (o.index && !o.quiet) ctx.err("Index was not unstashed.\n");
    if (outcome !== "refused") {
      wt.refresh(ix);
      ix.workTreeUpdated = true;
      ix.writeTo(lock);
    }
    if (s.untracked !== null && !restoreUntracked(repo, s.untracked, wt)) {
      ctx.error("could not restore untracked files from stash");
      outcome = "refused";
    }
    return { outcome, showStatus: true };
  } finally {
    lock.rollback();
  }
}

/** The current index with the staged changes of the stash; null when there are none. */
function stagedTree(repo: Repository, ix: Index, s: StashEntry, current: Oid): Oid | null {
  if (s.baseTree === s.indexTree || current === s.indexTree) return null;
  const copy = ix.clone();
  if (!applyToIndex(repo, copy, treeChanges(repo, s.baseTree, s.indexTree))) throw refuse(repo, "error: conflicts in index. Try without --index.");
  return copy.writeTree();
}

function mergeIn(repo: Repository, ix: Index, wt: WorkTree, s: StashEntry, current: Oid, o: ApplyRequest): ApplyOutcome {
  const { ctx } = repo;
  const labels = { ours: o.labels?.ours ?? "Updated upstream", theirs: o.labels?.theirs ?? "Stashed changes", base: o.labels?.base ?? "Stash base" };
  const talk = !o.quiet && mergeVerbosity(repo) > 0;
  if (s.tree === s.baseTree) {
    if (talk) ctx.out("Already up to date.\n");
    return "applied";
  }
  const r = mergeTrees(repo, s.baseTree, current, s.tree, { ...mergeOptions(repo, labels), ...(o.style ? { style: o.style } : {}) });
  if (!applyTreeMerge(repo, ix, wt, current, r, "merge")) return "refused";
  repo.refs.setNote("AUTO_MERGE", r.tree);
  if (talk) printMergeMessages(repo, r);
  if (r.clean) return "applied";
  writeText(ctx.fs, repo.gitPath("MERGE_LABELS"), `${labels.base}\n${labels.ours}\n${labels.theirs}\n`);
  return "conflicts";
}

/** Changes to files that a sparse checkout leaves out would go unnoticed, so check these out. */
function writeHidden(ix: Index, wt: WorkTree, before: Index): void {
  if (!ix.rows.some((e) => e.skipWorktree && before.peek(e.path)?.oid !== e.oid)) return;
  for (const e of ix.entries) {
    if (!e.skipWorktree || before.peek(e.path)?.oid === e.oid) continue;
    e.skipWorktree = false;
    wt.checkout(e, { force: true });
  }
}

/** Unstage what the merge staged, except for new files, or stage what was staged when the stash was made. */
function settleIndex(repo: Repository, ix: Index, before: Index, staged: Oid | null): void {
  const { ctx } = repo;
  const merged = new Map(ix.entries.map((e) => [e.path, e] as const));
  // Entries from the merge know the files best.
  const best = (path: BStr, mode: number, oid: Oid): IndexEntry | null => {
    const e = merged.get(path);
    return e && e.mode === mode && e.oid === oid ? e : null;
  };
  if (staged !== null) {
    const list: IndexEntry[] = [];
    listTree(repo, staged, (path, mode, oid) => {
      const e = best(path, mode, oid) ?? makeEntry(path, mode, oid);
      e.skipWorktree = merged.get(path)?.skipWorktree ?? false;
      list.push(e);
    });
    ix.replaceAll(list);
    return;
  }
  const fresh = ix.entries.filter((e) => !before.has(e.path));
  ix.replaceAll(before.entries.map((e) => best(e.path, e.mode, e.oid) ?? { ...e, skipWorktree: merged.get(e.path)?.skipWorktree ?? false }));
  for (const e of fresh) {
    if (ix.add(e, { replace: false })) continue;
    ctx.error(`'${e.path}' appears as both a file and as a directory`);
    ix.add(e, { replace: true });
  }
}

/** Write files that were not tracked. False when some exist already; those stay as they are. */
function restoreUntracked(repo: Repository, tree: Oid, wt: WorkTree): boolean {
  let good = true;
  listTree(repo, tree, (path, mode, oid) => {
    if (!wt.checkout(makeEntry(path, mode, oid), { refreshStat: false })) good = false;
  });
  return good;
}
