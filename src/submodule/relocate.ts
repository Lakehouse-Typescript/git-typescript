import { ConfigFile } from "../config/edit.js";
import type { Index } from "../index/index.js";
import { isDir } from "../platform/types.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import type { WorkTree } from "../worktree/worktree.js";
import { connect } from "./connect.js";
import { submoduleGitDir } from "./gitdir.js";
import { gitlinks } from "./links.js";
import { forgetSubmodules, submodules } from "./modules.js";
import { forgetOpened, openSubmodule } from "./repo.js";

/** Moving and removing submodules, and keeping .gitmodules in step. */

const MODULES = ".gitmodules";

/** Whether .gitmodules can be changed and staged without taking along edits of the user. */
export function gitmodulesClean(ix: Index, wt: WorkTree): boolean {
  const e = ix.get(MODULES);
  const st = wt.lstat(MODULES);
  return !e || !st || !wt.isModified(ix, e, st, { ignoreValid: true });
}

/** Change the section of the submodule at `path`; false when there is nothing to change. */
function changeSection(repo: Repository, path: BStr, change: (file: ConfigFile, name: BStr) => void): boolean {
  const { ctx } = repo;
  if (!ctx.fs.stat(`${repo.requireWorkTree()}/${MODULES}`)) return false;
  const name = submodules(repo).byPath(path)?.name;
  if (name === undefined) {
    ctx.warning(`Could not find section in .gitmodules where path=${path}`);
    return false;
  }
  change(new ConfigFile(ctx, `${repo.workTree}/${MODULES}`, MODULES), name);
  forgetSubmodules(repo);
  return true;
}

export function renameInGitmodules(repo: Repository, from: BStr, to: BStr): boolean {
  return changeSection(repo, from, (f, name) => f.set(`submodule.${name}.path`, to));
}

export function removeFromGitmodules(repo: Repository, path: BStr): boolean {
  return changeSection(repo, path, (f, name) => void f.renameSection(`submodule.${name}`, null));
}

export function stageGitmodules(ix: Index, wt: WorkTree): void {
  const st = wt.lstat(MODULES);
  if (!st) return;
  wt.resetAttributes();
  ix.add(wt.entryFor(ix, MODULES, st));
}

/** After a move: join a submodule and its git directory again, and the submodules inside with theirs. */
export function reconnect(repo: Repository, path: BStr, gitDir: BStr): void {
  connect(repo, `${repo.requireWorkTree()}/${path}`, gitDir);
  forgetOpened(repo);
  const sub = openSubmodule(repo, path);
  if (!sub) return;
  for (const { path: p } of gitlinks(sub, [])) {
    const name = submodules(sub).byPath(p)?.name;
    const dot = sub.ctx.fs.lstat(`${sub.workTree}/${p}/.git`);
    if (name !== undefined && dot && !isDir(dot.mode)) reconnect(sub, p, submoduleGitDir(sub, name));
  }
}
