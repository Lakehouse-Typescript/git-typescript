import type { Oid } from "../objects/hash.js";
import { Repository } from "../repository.js";
import { isGitDir, readGitFile } from "../setup.js";
import { isDir, S_IFLNK, S_IFMT } from "../platform/types.js";
import type { BStr } from "../util/bytes.js";
import { ExitError, fatal, GitError } from "../util/errors.js";
import { submoduleGitDir } from "./gitdir.js";
import type { Gitlink } from "./links.js";
import { isActiveSubmodule, submodules } from "./modules.js";

/** Finding and opening the repositories of submodules. */

/** Variables that describe one repository and must not leak into another. */
export const LOCAL_ENV = [
  "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_CONFIG", "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT", "GIT_OBJECT_DIRECTORY", "GIT_DIR", "GIT_WORK_TREE",
  "GIT_IMPLICIT_WORK_TREE", "GIT_GRAFT_FILE", "GIT_INDEX_FILE", "GIT_NO_REPLACE_OBJECTS", "GIT_REPLACE_REF_BASE", "GIT_PREFIX", "GIT_SHALLOW_FILE", "GIT_COMMON_DIR",
];
const KEPT = new Set(["GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT"]);

/** What differs in the environment inside a submodule: nothing about the superproject stays. Settings from -c carry over. */
export function submoduleEnvChanges(gitDir: BStr | null): Record<string, BStr | undefined> {
  const out: Record<string, BStr | undefined> = {};
  for (const k of LOCAL_ENV) if (!KEPT.has(k)) out[k] = undefined;
  if (gitDir !== null) out["GIT_DIR"] = gitDir;
  return out;
}
/** The complete environment for work inside a submodule. */
export function submoduleEnv(env: Record<string, BStr>, gitDir: BStr | null = ".git"): Record<string, BStr> {
  const out = { ...env };
  for (const [k, v] of Object.entries(submoduleEnvChanges(gitDir))) {
    if (v === undefined) delete out[k];
    else out[k] = v;
  }
  return out;
}

/** Git directory that the ".git" entry of a populated submodule leads to; null when there is none. */
export function populatedGitDir(repo: Repository, path: BStr): BStr | null {
  const { ctx } = repo;
  const dot = `${repo.requireWorkTree()}/${path}/.git`;
  const st = ctx.fs.stat(dot);
  if (!st) return null;
  if (isDir(st.mode)) return isGitDir(ctx, dot) ? dot : null;
  try {
    return readGitFile(ctx, dot);
  } catch (e) {
    if (e instanceof GitError) return null;
    throw e;
  }
}
/** Fail when a submodule is reached through a symbolic link. */
export function refuseSymlinks(repo: Repository, path: BStr): void {
  const { ctx } = repo;
  const top = repo.requireWorkTree();
  const isLink = (p: BStr): boolean => ((ctx.fs.lstat(`${top}/${p}`)?.mode ?? 0) & S_IFMT) === S_IFLNK;
  for (let at = path.indexOf("/"); at > 0; at = path.indexOf("/", at + 1)) {
    const lead = path.slice(0, at);
    if (!isLink(lead)) continue;
    ctx.error(`expected '${lead}' in submodule path '${path}' not to be a symbolic link`);
    throw new ExitError(128);
  }
  if (!isLink(path)) return;
  ctx.error(`expected submodule path '${path}' not to be a symbolic link`);
  throw new ExitError(128);
}
/** Fail when the ".git" file of a submodule leads nowhere. */
export function checkGitFile(repo: Repository, path: BStr): void {
  refuseSymlinks(repo, path);
  const { ctx } = repo;
  const dot = `${repo.requireWorkTree()}/${path}/.git`;
  const st = ctx.fs.stat(dot);
  if (st && !isDir(st.mode)) readGitFile(ctx, dot, `${path}/.git`);
}
/** The same, also for a ".git" directory that is no repository. */
export function checkDotGit(repo: Repository, path: BStr): void {
  checkGitFile(repo, path);
  const { ctx } = repo;
  const dot = `${repo.requireWorkTree()}/${path}/.git`;
  if (ctx.fs.stat(dot) && populatedGitDir(repo, path) === null) throw fatal(`'${path}/.git' not recognized as a git repository`, "NOT_A_REPOSITORY");
}
export function isPopulated(repo: Repository, path: BStr): boolean {
  return populatedGitDir(repo, path) !== null;
}

/** Both the library and status use the index name, even when the displayed path is relative. */
export function inspectGitlink(repo: Repository, link: Gitlink): {
  name: BStr;
  state: "conflicted" | "uninitialized" | "current" | "different";
  head: Oid | null;
} {
  const { path } = link;
  const module = submodules(repo).byPath(path);
  if (!module) throw fatal(`no submodule mapping found in .gitmodules for path '${path}'`);
  const { name } = module;
  if (link.unmerged) return { name, state: "conflicted", head: null };
  const active = isActiveSubmodule(repo, path, name);
  checkGitFile(repo, path);
  const checkout = active ? openSubmodule(repo, path) : null;
  if (!checkout) return { name, state: "uninitialized", head: null };
  const head = checkout.head();
  return { name, state: head === null || head === link.oid ? "current" : "different", head };
}

const open = new WeakMap<Repository, Map<BStr, Repository>>();

/** The repository checked out at a submodule path, or null when it is not populated. */
export function openSubmodule(repo: Repository, path: BStr): Repository | null {
  const gitDir = populatedGitDir(repo, path);
  return gitDir === null ? null : openAt(repo, path, gitDir);
}

/** Commit checked out in a nested repository, or null when there is none. */
export function checkedOutCommit(repo: Repository, path: BStr): Oid | null {
  try {
    return openSubmodule(repo, path)?.refs.oid("HEAD") ?? null;
  } catch {
    return null;
  }
}

/** A submodule's repository even when nothing is checked out: by its path, else by its name below modules/. */
export function openSubmoduleStore(repo: Repository, path: BStr, name: BStr | null = submodules(repo).byPath(path)?.name ?? null): Repository | null {
  if (repo.workTree !== null) {
    const r = openSubmodule(repo, path);
    if (r) return r;
  }
  if (name === null) return null;
  const dir = submoduleGitDir(repo, name);
  return isGitDir(repo.ctx, dir) ? openAt(repo, path, dir) : null;
}

function openAt(repo: Repository, path: BStr, gitDir: BStr): Repository {
  let memo = open.get(repo);
  if (!memo) open.set(repo, (memo = new Map()));
  const key = `${path}\0${gitDir}`;
  let r = memo.get(key);
  if (!r) {
    const at = repo.workTree === null ? null : `${repo.workTree}/${path}`;
    const inside = at !== null && repo.ctx.fs.stat(`${at}/.git`) !== null;
    const ctx = repo.ctx.derive({ cwd: inside ? at : gitDir, env: submoduleEnv(repo.ctx.env, inside ? ".git" : gitDir) });
    r = Repository.discover(ctx);
    memo.set(key, r);
  }
  return r;
}
/** Forget opened submodules after their configuration or layout changed. */
export function forgetOpened(repo: Repository): void {
  open.delete(repo);
}
