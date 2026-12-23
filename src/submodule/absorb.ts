import type { Repository } from "../repository.js";
import { isDir } from "../platform/types.js";
import type { BStr } from "../util/bytes.js";
import { fatal, GitError, strerror } from "../util/errors.js";
import { mkdirs, readDirOrEmpty, readText } from "../util/fsutil.js";
import { dirname } from "../util/paths.js";
import { connect } from "./connect.js";
import { checkGitDir, submoduleGitDir } from "./gitdir.js";
import { gitlinkPaths } from "./links.js";
import { submodules } from "./modules.js";
import { forgetOpened, openSubmodule, populatedGitDir, refuseSymlinks } from "./repo.js";

/**
 * Move the git directory of a submodule from its work tree to where the
 * superproject keeps them, and do the same for the submodules inside it.
 */
export function absorbGitDir(repo: Repository, path: BStr, superPrefix: BStr): void {
  const { ctx } = repo;
  const { fs } = ctx;
  refuseSymlinks(repo, path);
  const place = `${repo.requireWorkTree()}/${path}`;
  const dot = `${place}/.git`;
  const st = fs.lstat(dot);
  if (!st) return;
  const found = populatedGitDir(repo, path);
  const inside = isDir(st.mode);
  if (found === null || inside) {
    const s = submodules(repo).byPath(path);
    if (!s) throw fatal(`could not lookup name for submodule '${path}'`);
    const target = submoduleGitDir(repo, s.name);
    if (found === null && inside) throw fatal(`could not open '${path}/.git' for writing: Is a directory`);
    if (!inside && !readText(fs, dot)?.startsWith("gitdir: ")) throw fatal(`invalid gitfile format: ${path}`);
    if (found !== null) {
      if (readDirOrEmpty(fs, `${dot}/worktrees`).length) throw fatal(`relocate_gitdir for submodule '${path}' with more than one worktree not supported`);
      checkGitDir(repo, s.name);
      mkdirs(fs, dirname(target));
      const from = fs.realpath(dot);
      ctx.err(`Migrating git directory of '${superPrefix}${path}' from\n'${from}' to\n'${target}'\n`);
      try {
        fs.rename(from, target);
      } catch (cause) {
        throw fatal(`could not migrate git directory from '${from}' to '${target}': ${strerror(cause)}`);
      }
    }
    connect(repo, place, target);
    forgetOpened(repo);
  }
  const sub = openSubmodule(repo, path);
  if (!sub) return;
  // A daemon that watched the old place has stopped; this starts one for the new place.
  if (inside) sub.readIndex().askMonitor();
  try {
    for (const inner of gitlinkPaths(sub)) absorbGitDir(sub, inner, `${superPrefix}${path}/`);
  } catch (e) {
    if (!(e instanceof GitError)) throw e;
    ctx.err(`fatal: ${e.message}\n`);
    throw fatal(`could not recurse into submodule '${path}'`);
  }
}
