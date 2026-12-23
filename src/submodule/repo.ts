import { Repository } from "../repository.js";
import { isGitDir, readGitFile } from "../setup.js";
import { isDir } from "../platform/types.js";
import type { BStr } from "../util/bytes.js";
import { fatal, GitError } from "../util/errors.js";
import { join } from "../util/paths.js";
import { submodules } from "./modules.js";

/** Finding and opening the repositories of submodules. */

/** Variables that describe one repository and must not leak into another. */
export const LOCAL_ENV = [
  "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_CONFIG", "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT", "GIT_OBJECT_DIRECTORY", "GIT_DIR", "GIT_WORK_TREE",
  "GIT_IMPLICIT_WORK_TREE", "GIT_GRAFT_FILE", "GIT_INDEX_FILE", "GIT_NO_REPLACE_OBJECTS", "GIT_REPLACE_REF_BASE", "GIT_PREFIX", "GIT_SHALLOW_FILE", "GIT_COMMON_DIR",
];
const KEPT = new Set(["GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT"]);

/** Environment for work inside a submodule: ours, less what is about the superproject. Settings from -c carry over. */
export function submoduleEnv(env: Record<string, BStr>, gitDir: BStr | null = ".git"): Record<string, BStr> {
  const out = { ...env };
  for (const k of LOCAL_ENV) if (!KEPT.has(k)) delete out[k];
  if (gitDir !== null) out["GIT_DIR"] = gitDir;
  return out;
}

/** Git directory a submodule has, or will have, inside the superproject. */
export function submoduleGitDir(repo: Repository, name: BStr): BStr {
  if (repo.layout.extensions.has("submodulepathconfig")) {
    const p = repo.config.get(`submodule.${name}.gitdir`);
    if (p === null) {
      throw fatal(`the 'submodule.${name}.gitdir' config does not exist in '${repo.show(repo.configPath)}'. Please ensure it is set, for example by running something like: 'git config submodule.${name}.gitdir .git/modules/${name}'. For details see the extensions.submodulePathConfig documentation.`);
    }
    return join(repo.workTree ?? repo.gitDir, p);
  }
  return `${repo.gitDir}/modules/${name}`;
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
export function isPopulated(repo: Repository, path: BStr): boolean {
  return populatedGitDir(repo, path) !== null;
}

const open = new WeakMap<Repository, Map<BStr, Repository>>();

/** The repository checked out at a submodule path, or null when it is not populated. */
export function openSubmodule(repo: Repository, path: BStr): Repository | null {
  const gitDir = populatedGitDir(repo, path);
  return gitDir === null ? null : openAt(repo, path, gitDir);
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
    const inside = at !== null && isDirectory(repo, at);
    const ctx = repo.ctx.derive({ cwd: inside ? at : gitDir, env: submoduleEnv(repo.ctx.env, inside ? ".git" : gitDir) });
    r = Repository.discover(ctx);
    memo.set(key, r);
  }
  return r;
}
const isDirectory = (repo: Repository, p: BStr): boolean => {
  const st = repo.ctx.fs.stat(p);
  return st !== null && isDir(st.mode);
};
/** Forget opened submodules after their configuration or layout changed. */
export function forgetOpened(repo: Repository): void {
  open.delete(repo);
}
