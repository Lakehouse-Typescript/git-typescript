import { ConfigFile } from "../config/edit.js";
import type { Index } from "../index/index.js";
import { MODE_GITLINK, modeType } from "../objects/tree.js";
import { isDir } from "../platform/types.js";
import type { Repository } from "../repository.js";
import { unbin, type BStr } from "../util/bytes.js";
import { fatal, strerror } from "../util/errors.js";
import { mkdirs } from "../util/fsutil.js";
import { dirname, relative } from "../util/paths.js";
import type { WorkTree } from "../worktree/worktree.js";
import { forgetSubmodules, submodules } from "./modules.js";
import { forgetOpened, openSubmodule, populatedGitDir, submoduleGitDir } from "./repo.js";

/** Moving submodules and their git directories, and keeping .gitmodules in step. */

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

/** Point a submodule's work tree and git directory at each other, and those of the submodules inside. */
export function connectWorkTree(repo: Repository, path: BStr, gitDir: BStr): void {
  const { ctx } = repo;
  const work = `${repo.requireWorkTree()}/${path}`;
  mkdirs(ctx.fs, work);
  ctx.fs.writeFile(`${work}/.git`, unbin(`gitdir: ${relative(work, gitDir)}\n`));
  new ConfigFile(ctx, `${gitDir}/config`).set("core.worktree", relative(gitDir, work));
  forgetOpened(repo);
  const sub = openSubmodule(repo, path);
  if (!sub) return;
  for (const p of gitlinks(sub)) {
    const inner = submodules(sub).byPath(p)?.name;
    if (inner !== undefined && ctx.fs.stat(`${sub.workTree}/${p}/.git`) && !isDirectory(sub, `${sub.workTree}/${p}/.git`)) connectWorkTree(sub, p, submoduleGitDir(sub, inner));
  }
}

const gitlinks = (repo: Repository): BStr[] => {
  const out: BStr[] = [];
  for (const e of repo.readIndex().entries) if (e.mode === MODE_GITLINK && out[out.length - 1] !== e.path) out.push(e.path);
  return out;
};
const isDirectory = (repo: Repository, p: BStr): boolean => {
  const st = repo.ctx.fs.lstat(p);
  return st !== null && isDir(st.mode);
};

/** Move a git directory that lies inside a submodule's work tree into the superproject; `above` goes before the path in messages. */
export function absorbGitDir(repo: Repository, path: BStr, above: BStr = ""): void {
  const { ctx } = repo;
  const { fs } = ctx;
  const from = `${repo.requireWorkTree()}/${path}/.git`;
  if (!fs.lstat(from)) return;
  const shown = above + path;
  const name = submodules(repo).byPath(path)?.name;
  if (isDirectory(repo, from)) {
    if (name === undefined) throw fatal(`could not lookup name for submodule '${path}'`);
    if (fs.lstat(`${from}/worktrees`) && fs.readdir(`${from}/worktrees`).length) {
      throw fatal(`relocate_gitdir for submodule '${path}' with more than one worktree not supported`);
    }
    const to = submoduleGitDir(repo, name);
    mkdirs(fs, dirname(to));
    ctx.err(`Migrating git directory of '${shown}' from\n'${fs.realpath(from)}' to\n'${fs.realpath(dirname(to))}/${to.slice(to.lastIndexOf("/") + 1)}'\n`);
    try {
      fs.rename(from, to);
    } catch (e) {
      throw fatal(`could not migrate git directory from '${from}' to '${to}': ${strerror(e)}`);
    }
    connectWorkTree(repo, path, to);
  } else if (populatedGitDir(repo, path) === null) {
    if (name === undefined) throw fatal(`could not lookup name for submodule '${path}'`);
    connectWorkTree(repo, path, submoduleGitDir(repo, name));
  }
  const sub = openSubmodule(repo, path);
  if (sub) for (const p of gitlinks(sub)) absorbGitDir(sub, p, shown + "/");
}

export const isGitlink = (mode: number): boolean => modeType(mode) === "commit";
