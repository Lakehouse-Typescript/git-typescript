import type { Repository } from "../repository.js";
import { isDir } from "../platform/types.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { mkdirs, readDirOrEmpty, readText } from "../util/fsutil.js";
import { dirname } from "../util/paths.js";
import { connect } from "./connect.js";
import { checkGitDir, submoduleGitDir } from "./gitdir.js";
import { submodules } from "./modules.js";
import { forgetOpened, populatedGitDir } from "./repo.js";
import { gitInside } from "./run.js";

/**
 * Move the git directory of a submodule from its work tree to where the
 * superproject keeps them, and do the same for the submodules inside it.
 */
export async function absorbGitDir(repo: Repository, path: BStr, superPrefix: BStr): Promise<void> {
  const { ctx } = repo;
  const { fs } = ctx;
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
        throw fatal(`could not migrate git directory from '${from}' to '${target}': ${(cause as Error).message}`);
      }
    }
    connect(repo, place, target);
    forgetOpened(repo);
  }
  const r = await gitInside(repo, path, ["submodule--helper", "absorbgitdirs", `--super-prefix=${superPrefix}${path}/`], { stdout: "inherit" });
  if (r.status !== 0) throw fatal(`could not recurse into submodule '${path}'`);
}
