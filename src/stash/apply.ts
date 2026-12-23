import { listTree } from "../diff/compare.js";
import { applyToIndex, treeChanges } from "../diff/tree-patch.js";
import { isFolded, makeEntry, type Index, type IndexEntry } from "../index/index.js";
import { applyTreeMerge, printMergeMessages } from "../merge/apply.js";
import { mergeOptions, mergeVerbosity } from "../merge/options.js";
import { mergeTrees, type TreeMergeOptions } from "../merge/ort.js";
import { runRerere } from "../merge/rerere.js";
import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { writeText } from "../util/fsutil.js";
import { resetEntries } from "../worktree/reset.js";
import { WorkTree } from "../worktree/worktree.js";
import { lockForStash, refuse, type StashEntry } from "./entry.js";

/** Bringing saved changes back. */

export interface ApplyRequest {
  /** Restore what was staged as staged. */
  index?: boolean;
  quiet?: boolean;
  /** Not a word about recorded conflicts either. */
  silent?: boolean;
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
    if (outcome === "applied") {
      writeHidden(ix, wt, before, staged);
      settleIndex(repo, ix, before, staged);
    }
    if (outcome !== "refused") {
      wt.refresh(ix);
      ix.workTreeUpdated = true;
      ix.writeTo(lock);
    }
    if (outcome === "conflicts") runRerere(repo, null, ix, o.silent);
    if (outcome !== "applied" && o.index && !o.quiet) ctx.err("Index was not unstashed.\n");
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
  const verbosity = o.quiet ? 0 : mergeVerbosity(repo);
  const talk = verbosity > 0;
  if (verbosity > 2) ctx.out(`Merging ${labels.ours} with ${labels.theirs}\n`);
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

/** Changes to files that a sparse checkout leaves out would go unnoticed, so check these out unless they get staged. */
function writeHidden(ix: Index, wt: WorkTree, before: Index, staged: Oid | null): void {
  const { repo } = wt;
  const noticed = (e: IndexEntry): boolean => before.peek(e.path)?.oid === e.oid || (staged !== null && repo.treeEntry(staged, e.path)?.oid === e.oid);
  const hidden = (): IndexEntry[] => ix.rows.filter((e) => e.skipWorktree && !noticed(e));
  if (hidden().some(isFolded)) ix.unfold();
  for (const e of hidden()) {
    e.skipWorktree = false;
    wt.checkout(e, { force: true });
  }
  if (!ix.sparse) before.unfold();
}

/** Unstage what the merge staged, except for new files, or stage what was staged when the stash was made. */
function settleIndex(repo: Repository, ix: Index, before: Index, staged: Oid | null): void {
  if (staged !== null) return resetEntries(repo, ix, staged);
  const fresh = ix.rows.filter((e) => !before.peek(e.path));
  const merged = new Map(ix.rows.map((e) => [e.path, e] as const));
  // Entries from the merge know the files best.
  ix.replaceAll(before.rows.map((e) => {
    const m = merged.get(e.path);
    return m && m.mode === e.mode && m.oid === e.oid ? m : { ...e, upToDate: false, fsmonitorValid: false, skipWorktree: m?.skipWorktree ?? false };
  }));
  for (const e of fresh) {
    if (ix.add(e, { replace: false })) continue;
    repo.ctx.error(`'${e.path}' appears as both a file and as a directory`);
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
