import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { fatal, GitError } from "../util/errors.js";
import { exists, mkdirs, readText, writeText } from "../util/fsutil.js";
import { dirname } from "../util/paths.js";
import { findLocal, openLocal } from "./local-source.js";

/** Use the objects in another directory as if they were ours. */
export function borrowFrom(repo: Repository, dir: BStr): void {
  const { fs } = repo.ctx;
  const file = `${repo.objectDir}/info/alternates`;
  const old = readText(fs, file) ?? "";
  if (old.split("\n").includes(dir)) return;
  mkdirs(fs, dirname(file));
  writeText(fs, file, `${old}${dir}\n`);
  repo.odb.refresh();
}

/** Borrow objects from other repositories on this machine. Optional ones only get a mention when that is impossible. */
export function addReferences(repo: Repository, list: readonly { path: BStr; optional: boolean }[]): void {
  const { ctx } = repo;
  for (const { path, optional } of list) {
    try {
      borrowFrom(repo, objectsOf(repo, path));
    } catch (e) {
      if (!optional || !(e instanceof GitError)) throw e;
      ctx.err(`info: Could not add alternate for '${path}': ${e.message}\n`);
    }
  }
}

function objectsOf(repo: Repository, path: BStr): BStr {
  const { ctx } = repo;
  const found = findLocal(ctx, path);
  if (path === "") throw fatal("path '' does not exist", "NOT_FOUND");
  if (!found || found.bundle) throw fatal(`reference repository '${path}' is not a local repository.`, "NOT_A_REPOSITORY");
  const other = openLocal(ctx, found.path);
  try {
    if (other.commonDir !== other.gitDir) throw fatal(`reference repository '${path}' as a linked checkout is not supported yet.`, "UNSUPPORTED");
    if (exists(ctx.fs, `${other.gitDir}/shallow`)) throw fatal(`reference repository '${path}' is shallow`, "INVALID_ARGUMENT");
    if (exists(ctx.fs, `${other.gitDir}/info/grafts`)) throw fatal(`reference repository '${path}' is grafted`, "INVALID_ARGUMENT");
    return other.objectDir;
  } finally {
    other.close();
  }
}
