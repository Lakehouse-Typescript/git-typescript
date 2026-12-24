import { clearOperationState } from "../commit/create.js";
import { mergeAutostash } from "../merge/autostash.js";
import { diffTreeIndex, listTree } from "../diff/compare.js";
import { DiffOptions } from "../diff/options.js";
import { isFolded, makeEntry, type Index, type IndexEntry } from "../index/index.js";
import { leaveConflicts } from "../merge/rerere.js";
import type { Oid } from "../objects/hash.js";
import { MODE_FILE, MODE_TREE, modeType } from "../objects/tree.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { ExitError, isStepError } from "../util/errors.js";
import type { SmudgeMeta } from "./convert.js";
import type { Pathspec } from "./pathspec.js";
import { loadSparse } from "./sparse.js";
import { reportFailures, unpackTrees, type UnpackOptions } from "./unpack.js";
import { WorkTree } from "./worktree.js";

/** Moving a branch, the index and the files to another commit. */

/**
 * soft: only HEAD. mixed: the index as well. hard: files too, whatever they hold.
 * merge: files too, except for changes that are not staged.
 * keep: files that differ between the two commits, as long as they have no changes.
 */
export type ResetMode = "soft" | "mixed" | "hard" | "merge" | "keep";

/**
 * Give the directories that a sparse index has in one row what they have in a
 * tree, as far as selected. Returns those whose files need no look after that.
 * With `keep`, only the ones that differ get their files back.
 */
export function resetFolded(repo: Repository, ix: Index, tree: Oid | null, spec: Pathspec | null, o: { keep?: boolean } = {}): Set<BStr> {
  const settled = new Set<BStr>();
  if (!ix.sparse) return settled;
  const open = new Set<BStr>();
  for (const e of ix.rowsFor(spec)) {
    if (!isFolded(e)) continue;
    const dir = e.path.slice(0, -1);
    const want = tree === null ? null : repo.treeEntry(tree, dir);
    if ((spec && !spec.selects(e)) || want?.oid === e.oid) settled.add(dir);
    else if (o.keep || want?.mode !== MODE_TREE) open.add(dir);
    else {
      settled.add(dir);
      e.oid = want.oid;
      ix.touch(e.path);
    }
  }
  if (!open.size) return settled;
  ix.unfoldOnly(open);
  return resetFolded(repo, ix, tree, spec, o);
}

/** Make index entries what a tree has, without looking at files. With `noteMissing`, paths the tree lacks stay as files to be added. */
export function resetEntries(repo: Repository, ix: Index, tree: Oid | null, o: { spec?: Pathspec; noteMissing?: boolean } = {}): void {
  const { spec } = o;
  const chosen = (e: { path: BStr; mode: number }): boolean => !spec || spec.selects(e);
  const fresh: IndexEntry[] = [];
  const known = new Set<BStr>();
  const sparse = loadSparse(repo);
  if (o.noteMissing) ix.unfold();
  const settled = resetFolded(repo, ix, tree, spec ?? null);
  if (tree !== null) {
    const add = (path: BStr, mode: number, oid: Oid): void => {
      if (!chosen({ path, mode })) return;
      known.add(path);
      const old = ix.get(path);
      if (old && old.oid === oid && old.mode === mode) return;
      const e = makeEntry(path, mode, oid);
      e.skipWorktree = old ? old.skipWorktree : sparse !== null && !sparse.includes(path);
      fresh.push(e);
    };
    listTree(repo, tree, add, "", (dir) => !settled.has(dir) && (!spec || spec.mayContain(dir)));
  }
  const gone = ix.rows.filter((e) => !isFolded(e) && !known.has(e.path) && chosen(e));
  const last = new Set<BStr>();
  const drop: BStr[] = [];
  for (const e of gone) {
    if (last.has(e.path)) continue;
    last.add(e.path);
    if (!o.noteMissing) drop.push(e.path);
    else {
      const n = makeEntry(e.path, MODE_FILE, repo.odb.write("blob", new Uint8Array(0)));
      n.intentToAdd = true;
      n.skipWorktree = e.skipWorktree;
      fresh.push(n);
    }
  }
  ix.removeMany(drop);
  ix.addMany(fresh);
}

export interface ResetFilesOptions {
  /** Move submodules too. */
  recurse?: boolean;
  /** Where the files come from, for filters that ask. */
  origin?: SmudgeMeta;
  /** Show how the update of the files goes. */
  progress?: boolean;
}

/** Bring index and files to `to` for one of the modes that touch files. False, with nothing changed, when that would lose something. */
export function resetFiles(repo: Repository, ix: Index, to: Oid | null, mode: "hard" | "merge" | "keep", o: ResetFilesOptions = {}): boolean {
  const wt = new WorkTree(repo, () => ix);
  wt.recurse = o.recurse ?? false;
  const tree = to === null ? null : repo.node(to).tree;
  const head = repo.head();
  if (mode === "keep" && head === null) {
    repo.ctx.error("You do not have a valid HEAD.");
    return false;
  }
  if (mode === "keep") {
    const path = unseenChange(repo, ix, wt, tree);
    if (path !== null) {
      reportFailures(repo, [{ kind: "modified", paths: [path] }], null);
      return false;
    }
  }
  const how: Partial<UnpackOptions> =
    mode === "hard" ? { reset: "untracked" } : mode === "keep" ? { trees: [repo.node(head!).tree, tree], keepMissing: true } : { dropUnmerged: true };
  const r = unpackTrees(repo, ix, wt, { trees: [tree], ...how, merge: true, update: true, command: "reset", stopEarly: true, origin: o.origin, progress: o.progress });
  if (!r.ok) {
    reportFailures(repo, r.failures, null);
    return false;
  }
  ix.clearUndo();
  if (mode === "keep") resetEntries(repo, ix, tree);
  return true;
}

/** A changed file that we were told not to look at, and whose entry would change. */
function unseenChange(repo: Repository, ix: Index, wt: WorkTree, tree: Oid | null): BStr | null {
  const o = new DiffOptions(repo);
  o.recursive = true;
  const staged = new Set(diffTreeIndex(repo, tree, ix, null, o, { cached: true }).map((p) => p.two.path));
  for (const e of staged.size ? ix.rows : []) {
    if (!(e.skipWorktree || e.assumeValid) || !staged.has(e.path) || modeType(e.mode) === "commit") continue;
    const st = wt.lstat(e.path, () => {});
    if (st && !wt.isUnchanged(ix, e, st)) return e.path;
  }
  return null;
}

/** Let HEAD, or the branch it is on, point to a commit, call `moved`, and end whatever operation was in progress. */
export function moveHead(repo: Repository, to: Oid | null, name: BStr, moved?: () => void): void {
  if (to !== null) {
    const { refs, ctx } = repo;
    const action = ctx.env["GIT_REFLOG_ACTION"];
    const old = repo.head();
    const message = action ? `${action}: updating ` : null;
    if (old !== null) refs.rememberHead(old, { old: refs.note("ORIG_HEAD"), message: message === null ? "" : `${message}ORIG_HEAD` });
    else if (refs.readRaw("ORIG_HEAD")) refs.delete("ORIG_HEAD", refs.note("ORIG_HEAD") ?? undefined, { noDeref: true, skipLog: true });
    try {
      refs.update("HEAD", to, old, { message: message === null ? `reset: moving to ${name}` : `${message}HEAD` });
    } catch (e) {
      if (!isStepError(e)) throw e;
      ctx.error(`update_ref failed for ref 'HEAD': ${e.message}`);
      throw new ExitError(1);
    }
  }
  moved?.();
  clearOperationState(repo);
  mergeAutostash.setAside(repo);
  leaveConflicts(repo);
}
