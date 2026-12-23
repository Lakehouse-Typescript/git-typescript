import { ConfigFile } from "../config/edit.js";
import { diffTreeIndex } from "../diff/compare.js";
import { DiffOptions } from "../diff/options.js";
import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { fatal, GitError } from "../util/errors.js";
import { reportFailures, unpackTrees } from "../worktree/unpack.js";
import { WorkTree } from "../worktree/worktree.js";
import { absorbGitDir } from "./absorb.js";
import { refuseSymlinks } from "./clone.js";
import { connect } from "./connect.js";
import { checkGitDir, submoduleGitDir } from "./gitdir.js";
import { isActiveSubmodule, submodules } from "./modules.js";
import { checkGitFile, forgetOpened, isPopulated, openSubmodule } from "./repo.js";

/** Taking the files of submodules along when the superproject moves (--recurse-submodules). */

export interface MoveOptions {
  /** Only find out whether it would work. */
  dryRun?: boolean;
  /** Throw away local changes. */
  force?: boolean;
  /** Path of this repository in the outermost one, with a trailing slash, for messages. */
  superPrefix?: BStr;
}

/** Whether a move of the superproject concerns the files of this submodule. */
export function followsAlong(repo: Repository, path: BStr): boolean {
  return isActiveSubmodule(repo, path);
}

/**
 * Bring the files of a submodule from one commit to another; null stands for
 * no files at all. Says what is wrong and returns false when that fails.
 */
export function moveSubmodule(repo: Repository, path: BStr, from: Oid | "HEAD" | null, to: Oid | null, o: MoveOptions): boolean {
  if (!followsAlong(repo, path)) return true;
  refuseSymlinks(repo, path);
  if (from !== null) {
    if (!o.force) checkGitFile(repo, path);
    if (!isPopulated(repo, path)) return true;
  }
  const { ctx } = repo;
  const above = o.superPrefix ?? "";
  const here = `${above}${path}/`;
  if (from !== null && !o.force && indexDirty(openSubmodule(repo, path)!)) {
    ctx.error(`submodule '${path}' has dirty index`);
    return false;
  }
  if (!o.dryRun) {
    if (from !== null) absorbGitDir(repo, path, above);
    else appear(repo, path, here);
  }
  const sub = openSubmodule(repo, path);
  if (!sub) return true;
  // The dry run has compared both commits, so the real one just takes the new one.
  const single = o.force || (from !== null && !o.dryRun);
  if (!readTrees(sub, single ? [to] : [from, to], { dryRun: !!o.dryRun, reset: single, superPrefix: here })) {
    ctx.error(`Submodule '${path}' could not be updated.`);
    return false;
  }
  if (o.dryRun) return true;
  if (to === null) vanish(repo, path, sub);
  else sub.refs.transaction().update("HEAD", to, undefined, { noDeref: true, message: "" }).commit();
  return true;
}

function indexDirty(sub: Repository): boolean {
  const head = sub.head();
  if (head === null) {
    sub.ctx.err("fatal: ambiguous argument 'HEAD': unknown revision or path not in the working tree.\nUse '--' to separate paths from revisions, like this:\n'git <command> [<revision>...] -- [<file>...]'\n");
    return true;
  }
  const opts = new DiffOptions(sub);
  opts.recursive = true;
  opts.quick = true;
  opts.ignoreSubmodules = "none";
  return diffTreeIndex(sub, sub.peelTo(head, "tree"), sub.readIndex(), null, opts, { cached: true }).length > 0;
}

/** Tie a work tree to the git directory that is already there. */
function appear(repo: Repository, path: BStr, here: BStr): void {
  const { name } = submodules(repo).byPath(path)!;
  checkGitDir(repo, name);
  connect(repo, `${repo.requireWorkTree()}/${path}`, submoduleGitDir(repo, name));
  forgetOpened(repo);
  const sub = openSubmodule(repo, path);
  if (!sub) repo.ctx.err("fatal: gitfile does not point to a valid repository: .git\n");
  // Its index may still speak of files from another time.
  if (!sub || !readTrees(sub, [null], { dryRun: false, reset: true, superPrefix: here, alone: true })) throw fatal("could not reset submodule index");
}

function vanish(repo: Repository, path: BStr, sub: Repository): void {
  const { fs } = repo.ctx;
  const dir = `${repo.requireWorkTree()}/${path}`;
  fs.unlink(`${dir}/.git`);
  try {
    fs.rmdir(dir);
  } catch {
    // Untracked files stay.
  }
  new ConfigFile(sub.ctx, sub.configPath, sub.show(sub.configPath)).unset("core.worktree");
  forgetOpened(repo);
}

interface ReadOptions {
  dryRun: boolean;
  reset: boolean;
  superPrefix: BStr;
  /** Do not go into the submodules inside. */
  alone?: boolean;
}

/** `git read-tree` inside a submodule. */
function readTrees(sub: Repository, commits: (Oid | "HEAD" | null)[], o: ReadOptions): boolean {
  const { ctx } = sub;
  try {
    const lock = sub.lockIndex();
    try {
      const ix = sub.readIndex();
      if (!o.reset && ix.unmerged()) throw fatal("You need to resolve your current index first");
      const wt = new WorkTree(sub, () => ix);
      wt.recurse = !o.alone;
      wt.superPrefix = o.superPrefix;
      const trees = commits.map((c) => (c === null ? null : treeOf(sub, c)));
      const r = unpackTrees(sub, ix, wt, { trees, merge: true, update: !o.dryRun, dryRun: o.dryRun, reset: o.reset ? "untracked" : false, stopEarly: true, command: "merge" });
      if (!r.ok) {
        reportFailures(sub, r.failures, null, o.superPrefix);
        return false;
      }
      if (o.dryRun) return true;
      ix.clearUndo();
      ix.writeTo(lock);
      return true;
    } finally {
      lock.rollback();
    }
  } catch (e) {
    if (!(e instanceof GitError)) throw e;
    ctx.err(`fatal: ${e.message}\n`);
    return false;
  }
}

function treeOf(sub: Repository, commit: Oid | "HEAD"): Oid {
  const oid = commit === "HEAD" ? sub.head() : commit;
  if (oid === null) throw fatal("Not a valid object name HEAD");
  const tree = sub.odb.has(oid) ? sub.peelTo(oid, "tree") : null;
  if (tree === null) throw fatal(`failed to unpack tree object ${commit}`);
  return tree;
}
