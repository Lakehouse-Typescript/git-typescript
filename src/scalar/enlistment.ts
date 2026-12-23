import type { Context } from "../context.js";
import { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { isDirectory } from "../util/fsutil.js";
import { basename, dirname, isInside } from "../util/paths.js";

/** A repository with the directory that belongs to it: the one above when its work tree is called "src". */
export interface Enlistment {
  repo: Repository;
  workTree: BStr;
  root: BStr;
  /** What was asked for: the root or only the work tree in it. */
  named: BStr;
}

/** The enlistment in a directory, or in its "src". */
export function findEnlistment(ctx: Context, dir: BStr | null): Enlistment {
  const base = dir === null ? ctx.cwd : ctx.abs(dir);
  if (!ctx.fs.stat(base)) throw fatal(`'${base}' does not exist`);
  const whole = isDirectory(ctx.fs, `${base}/src`);
  const e = enlistmentAt(ctx, whole ? `${base}/src` : base);
  return whole ? e : { ...e, named: e.workTree };
}

export function enlistmentAt(ctx: Context, dir: BStr): Enlistment {
  const cwd = ctx.fs.realpath(dir);
  const repo = Repository.discover(ctx.derive({ cwd }));
  const { workTree } = repo;
  if (workTree === null || !isInside(workTree, cwd) || isInside(repo.gitDir, cwd)) throw fatal("Scalar enlistments require a worktree", "INVALID_ARGUMENT");
  const root = basename(workTree) === "src" ? dirname(workTree) : workTree;
  return { repo, workTree, root, named: root };
}
