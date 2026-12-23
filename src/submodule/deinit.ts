import { runGit } from "../cli/nested.js";
import { ConfigFile } from "../config/edit.js";
import { isDir } from "../platform/types.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { fatal, GitError } from "../util/errors.js";
import { mkdirs, removeTree } from "../util/fsutil.js";
import { absorbGitDir } from "./absorb.js";
import { refuseSymlinks } from "./clone.js";
import { ownConfig } from "./edit.js";
import { submoduleGitDir } from "./gitdir.js";
import type { Gitlink, Names } from "./links.js";
import { submodules } from "./modules.js";
import { forgetOpened } from "./repo.js";

/** Empty a submodule's directory and forget its settings; its repository stays below the superproject's git directory. */
export async function deinitSubmodule(repo: Repository, link: Gitlink, names: Names, o: { force: boolean; quiet: boolean }): Promise<void> {
  const { ctx } = repo;
  const { fs } = ctx;
  const { path } = link;
  const s = submodules(repo).byPath(path);
  if (!s) return;
  const shown = names.show(path);
  const place = `${repo.requireWorkTree()}/${path}`;
  refuseSymlinks(repo, path);
  const st = fs.lstat(place);
  if (st && isDir(st.mode)) {
    const dot = fs.lstat(`${place}/.git`);
    if (dot && isDir(dot.mode)) {
      ctx.warning(`Submodule work tree '${shown}' contains a .git directory. This will be replaced with a .git file by using absorbgitdirs.`);
      await absorbGitDir(repo, path, "");
    }
    if (!o.force) {
      const r = await runGit(ctx, ["rm", "-qn", path], { cwd: repo.requireWorkTree(), stdout: "inherit" });
      if (r.status !== 0) throw fatal(`Submodule work tree '${shown}' contains local modifications; use '-f' to discard them`);
    }
    removeTree(fs, place);
    unsetWorkTree(repo, s.name, path);
    if (!o.quiet) ctx.out(`Cleared directory '${shown}'\n`);
  }
  try {
    mkdirs(fs, place);
  } catch {
    ctx.err(`could not create empty submodule directory ${shown}`);
  }
  forgetOpened(repo);
  const section = `submodule.${s.name}`;
  if (!repo.config.entries.some((e) => e.key.startsWith(`${section}.`))) return;
  ownConfig(repo).renameSection(section, null);
  repo.reloadConfig();
  if (!o.quiet) ctx.out(`Submodule '${s.name}' (${s.url ?? ""}) unregistered for path '${shown}'\n`);
}

/** The repository stays, but no longer belongs to a work tree. */
function unsetWorkTree(repo: Repository, name: BStr, path: BStr): void {
  const { ctx } = repo;
  const file = `${submoduleGitDir(repo, name)}/config`;
  let done = false;
  try {
    done = new ConfigFile(ctx, file, repo.show(file)).edit("core.worktree", null) === "ok";
  } catch (e) {
    if (!(e instanceof GitError)) throw e;
    ctx.error(e.message);
  }
  if (!done) ctx.warning(`Could not unset core.worktree setting in submodule '${path}'`);
}
