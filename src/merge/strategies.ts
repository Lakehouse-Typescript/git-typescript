import type { Index } from "../index/index.js";
import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { mergeBasesMany } from "../revision/graph.js";
import type { BStr } from "../util/bytes.js";
import { fatal, GitError } from "../util/errors.js";
import { writeText } from "../util/fsutil.js";
import { reportFailures, unpackTrees } from "../worktree/unpack.js";
import type { WorkTree } from "../worktree/worktree.js";
import { applyTreeMerge, printMergeMessages, refuseStaged, stagedPaths } from "./apply.js";
import { MergeFailure } from "./driver.js";
import { mergeOneFile, statesOf } from "./one-file.js";
import { mergeOptions, mergeVerbosity, strategyOptions } from "./options.js";
import { baseName, mergeCommits, type TreeMergeOptions, type TreeMergeResult } from "./ort.js";

/** The built-in merge strategies, working on an index that starts out as `head`. */

export interface MergeHead {
  oid: Oid;
  /** What the user calls it. */
  name: BStr;
}
export interface StrategyInput {
  repo: Repository;
  ix: Index;
  wt: WorkTree;
  bases: readonly Oid[];
  head: MergeHead;
  others: readonly MergeHead[];
  /** Values of -X. */
  options: readonly BStr[];
  /** Called by scripts. */
  plumbing?: boolean;
}
/** 0: merged. 1: conflicts are left in the index. 2: the strategy cannot do this. */
export type StrategyStatus = 0 | 1 | 2;

const TWO_HEADS = new Set(["ort", "recursive", "subtree"]);

export const STRATEGIES: Record<string, (i: StrategyInput) => StrategyStatus> = {
  octopus: (i) => contained(i, octopus),
  ort: (i) => ort(i, {}),
  ours,
  recursive: (i) => ort(i, {}),
  resolve: (i) => contained(i, resolve),
  subtree: (i) => ort(i, { subtree: "" }),
};

/** Strategies that are all the same code and merge exactly two heads. */
export const isTreeMerge = (name: BStr): boolean => TWO_HEADS.has(name);

const treeOf = (repo: Repository, oid: Oid): Oid => {
  const t = repo.peelTo(oid, "tree");
  if (t === null || (t !== repo.algo.emptyTree && !repo.odb.has(t))) throw fatal(`failed to unpack tree object ${oid}`);
  return t;
};

/** Broken objects end the strategy, not the whole merge. */
export function contained(i: StrategyInput, run: (i: StrategyInput) => StrategyStatus): StrategyStatus {
  try {
    return run(i);
  } catch (e) {
    if (!(e instanceof GitError)) throw e;
    i.repo.ctx.stdout.flush();
    i.repo.ctx.err(`fatal: ${e.message}\n`);
    return 2;
  }
}

/** Merge with rename detection. AUTO_MERGE names the merged tree, MERGE_LABELS what the conflict markers mean. */
export function ort(i: StrategyInput, more: Partial<TreeMergeOptions>): StrategyStatus {
  const { repo, ix, wt, head } = i;
  const { ctx } = repo;
  const [theirs] = i.others;
  if (!theirs || i.others.length > 1) {
    ctx.error("Not handling anything other than two heads merge.");
    return 2;
  }
  const o: TreeMergeOptions = { ...mergeOptions(repo, { ours: head.name, theirs: theirs.name }, i.plumbing), ...more };
  strategyOptions(o, i.options);
  const talk = mergeVerbosity(repo) > 0;
  const headTree = treeOf(repo, head.oid);
  const staged = stagedPaths(repo, ix, headTree);
  if (staged.length) {
    refuseStaged(repo, staged);
    return 2;
  }
  let r: TreeMergeResult;
  try {
    r = mergeCommits(repo, i.bases, head.oid, theirs.oid, o);
  } catch (e) {
    if (!(e instanceof MergeFailure)) throw e;
    e.explain(repo);
    return 2;
  }
  if (!applyTreeMerge(repo, ix, wt, headTree, r, "merge")) return 2;
  repo.refs.setNote("AUTO_MERGE", r.tree);
  if (talk) printMergeMessages(repo, r);
  if (r.clean) return 0;
  writeText(ctx.fs, repo.gitPath("MERGE_LABELS"), `${baseName(repo, i.bases)}\n${head.name}\n${theirs.name}\n`);
  return 1;
}

/** Keep our tree, whatever the others have. */
export function ours({ repo, ix, head }: StrategyInput): StrategyStatus {
  return stagedPaths(repo, ix, treeOf(repo, head.oid)).length ? 2 : 0;
}

/** Let every unmerged path be merged by itself. False when conflicts remain. */
function mergeUnmerged({ repo, ix, wt }: StrategyInput): boolean {
  const paths = [...new Set(ix.rows.filter((e) => e.stage !== 0).map((e) => e.path))];
  const left = paths.filter((p) => !mergeOneFile(repo, ix, wt, p, statesOf(ix, p)));
  if (left.length) repo.ctx.err("fatal: merge program failed\n");
  return left.length === 0;
}

/** Whether the index is not what HEAD has, saying so. */
function hasStaged({ repo, ix }: StrategyInput): boolean {
  const now = repo.head();
  const staged = stagedPaths(repo, ix, now === null ? null : repo.node(now).tree);
  if (staged.length) repo.ctx.because("WOULD_OVERWRITE");
  if (staged.length) repo.ctx.out(`Error: Your local changes to the following files would be overwritten by merge\n${staged.map((p) => `    ${p}\n`).join("")}`);
  return staged.length > 0;
}

/** Read the trees of a merge into index and files, settling what needs no look at contents. */
function readMerge({ repo, ix, wt }: StrategyInput, trees: readonly Oid[]): boolean {
  const r = unpackTrees(repo, ix, wt, { trees, merge: true, update: true, aggressive: true, stopEarly: true, command: "merge" });
  if (r.ok) ix.clearUndo();
  else reportFailures(repo, r.failures, null);
  return r.ok;
}

/** Merge two heads file by file, without following renames. */
export function resolve(i: StrategyInput): StrategyStatus {
  const { repo, ix } = i;
  const { ctx } = repo;
  if (hasStaged(i) || i.bases.length === 0 || i.others.length > 1) return 2;
  const wrong = i.options.find((o) => o !== "aggressive");
  if (wrong !== undefined) {
    ctx.stdout.flush();
    ctx.error(`unknown option \`${wrong}'`);
    return 2;
  }
  if (!readMerge(i, [...i.bases, i.head.oid, ...i.others.map((h) => h.oid)].map((c) => treeOf(repo, c)))) return 2;
  ctx.out("Trying simple merge.\n");
  if (!ix.unmerged()) return 0;
  ctx.out("Simple merge failed, trying Automatic merge.\n");
  return mergeUnmerged(i) ? 0 : 1;
}

/** Merge any number of heads one after the other, as long as only the last one needs help with conflicts. */
export function octopus(i: StrategyInput): StrategyStatus {
  const { repo, ix, wt, head } = i;
  const { ctx } = repo;
  if (i.others.length < 2) return 2;
  if (hasStaged(i)) return 2;
  const headTree = treeOf(repo, head.oid);
  // Everything merged so far, as commits and as a tree.
  let done: Oid[] = [head.oid];
  let tree = headTree;
  let onlyForward = true;
  let conflicts = false;
  for (const h of i.others) {
    if (conflicts) {
      ctx.out("Automated merge did not work.\nShould not be doing an octopus.\n");
      return 2;
    }
    const bases = mergeBasesMany(repo, h.oid, done);
    if (!bases.length) {
      ctx.err(`Unable to find common commit with ${h.name}\n`);
      return 1;
    }
    if (bases.includes(h.oid)) {
      ctx.out(`Already up to date with ${h.name}\n`);
      continue;
    }
    const theirs = treeOf(repo, h.oid);
    if (onlyForward && bases.includes(done[0]!)) {
      ctx.out(`Fast-forwarding to: ${h.name}\n`);
      const r = unpackTrees(repo, ix, wt, { trees: [headTree, theirs], merge: true, update: true, stopEarly: true, command: "merge" });
      if (!r.ok) {
        reportFailures(repo, r.failures, null);
        return 2;
      }
      done = [h.oid];
      tree = theirs;
      continue;
    }
    onlyForward = false;
    ctx.out(`Trying simple merge with ${h.name}\n`);
    if (!readMerge(i, [...bases.map((b) => treeOf(repo, b)), tree, theirs])) return 2;
    if (ix.unmerged()) {
      ctx.out("Simple merge did not work, trying automatic merge.\n");
      conflicts = !mergeUnmerged(i);
    }
    done.push(h.oid);
    if (!conflicts) tree = ix.writeTree();
  }
  return conflicts ? 1 : 0;
}
