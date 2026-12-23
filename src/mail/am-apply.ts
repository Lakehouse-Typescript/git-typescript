import { applyArguments } from "../apply/arguments.js";
import { Applier } from "../apply/engine.js";
import { firstLine } from "../commit/create.js";
import { diffTreeIndex } from "../diff/compare.js";
import { DiffOptions } from "../diff/options.js";
import { Index } from "../index/index.js";
import { applyTreeMerge, printMergeMessages, stagedPaths } from "../merge/apply.js";
import { mergeOptions } from "../merge/options.js";
import { mergeTrees } from "../merge/ort.js";
import { runRerere } from "../merge/rerere.js";
import type { BStr } from "../util/bytes.js";
import { ExitError } from "../util/errors.js";
import { writeText } from "../util/fsutil.js";
import { quotePath } from "../util/quote.js";
import { WorkTree } from "../worktree/worktree.js";
import type { Am } from "./am.js";

const BASE_INDEX = "patch-merge-index";

/** Apply the current patch to index and files, by a merge if that is asked for and needed. */
export function applyPatch(am: Am): "applied" | "applied before" | "failed" {
  const { repo, o } = am;
  if (runApply(am, ["--index"], { quiet: o.threeWay })) return "applied";
  if (!o.threeWay || !mergePatch(am)) return "failed";
  const head = repo.head();
  return stagedPaths(repo, repo.readIndex(), head === null ? null : repo.node(head).tree).length ? "applied" : "applied before";
}

function runApply(am: Am, args: readonly BStr[], how: { quiet?: boolean; indexFile?: BStr } = {}): boolean {
  const { repo, session, o } = am;
  const { ctx } = repo;
  const { options } = applyArguments(ctx, repo.config, [...o.apply, ...args]);
  options.prefix = "";
  options.indexFile = how.indexFile ?? null;
  if (how.quiet) options.verbosity = -1;
  try {
    return new Applier(ctx, repo, options, repo.config).run([{ name: session.shown("patch"), text: session.read("patch") ?? "" }]) === 0;
  } catch (e) {
    if (e instanceof ExitError) return false;
    throw e;
  }
}

/** Rebuild the files the patch was made for as far as it tells, and merge what it does to them. */
function mergePatch(am: Am): boolean {
  const { repo, session, o } = am;
  const { ctx } = repo;
  const file = session.path(BASE_INDEX);
  ctx.stdout.flush();
  session.remove(BASE_INDEX);
  if (!runApply(am, [`--build-fake-ancestor=${file}`])) {
    ctx.error("could not build fake ancestor");
    return false;
  }
  const before = Index.read(repo, file);
  const base = before.writeTree();
  am.say("Using index info to reconstruct a base tree...");
  const head = repo.head();
  const headTree = head === null ? null : repo.node(head).tree;
  if (!o.quiet) {
    const d = new DiffOptions(repo);
    d.recursive = true;
    for (const p of diffTreeIndex(repo, headTree, before, null, d, { cached: true })) {
      if (!p.two.mode || (p.one.mode && (p.one.mode ^ p.two.mode) & 0o170000)) continue;
      ctx.out(`${p.one.mode ? "M" : "A"}\t${quotePath(p.two.path)}\n`);
    }
  }
  if (!runApply(am, ["--cached"], { indexFile: file })) {
    ctx.error("Did you hand edit your patch?\nIt does not apply to blobs recorded in its index.");
    return false;
  }
  const theirs = Index.read(repo, file).writeTree();
  am.say("Falling back to patching base and 3-way merge...");
  if (merge(am, base, theirs)) return true;
  runRerere(repo, o.rerere);
  ctx.error("Failed to merge in the changes.");
  return false;
}

function merge(am: Am, base: string, theirs: string): boolean {
  const { repo, session, o } = am;
  const { ctx } = repo;
  const labels = { ours: "HEAD", theirs: firstLine(session.message), base: "constructed fake ancestor" };
  const lock = repo.lockIndex();
  try {
    const ix = repo.readIndex();
    const wt = new WorkTree(repo, () => ix);
    const ours = ix.writeTree();
    // The base has only the files of the patch, so directories would seem to be renamed that are not.
    const r = mergeTrees(repo, base, ours, theirs, { ...mergeOptions(repo, labels), directoryRenames: "none" });
    if (!applyTreeMerge(repo, ix, wt, ours, r, "merge")) return false;
    repo.refs.setNote("AUTO_MERGE", r.tree);
    if (!r.clean) writeText(ctx.fs, repo.gitPath("MERGE_LABELS"), `${labels.base}\n${labels.ours}\n${labels.theirs}\n`);
    if (!o.quiet) printMergeMessages(repo, r);
    ctx.stdout.flush();
    wt.refresh(ix);
    ix.writeTo(lock);
    lock.commit();
    return r.clean;
  } finally {
    lock.rollback();
  }
}
