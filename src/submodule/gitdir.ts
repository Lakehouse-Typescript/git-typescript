import { parseBool } from "../config/config.js";
import { ConfigFile } from "../config/edit.js";
import type { Repository } from "../repository.js";
import { isGitDir } from "../setup.js";
import { unbin, type BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { exists, isDirectory, readDirOrEmpty } from "../util/fsutil.js";
import { join } from "../util/paths.js";

/** Where the superproject keeps the git directories of its submodules. */

const managed = (repo: Repository): boolean => {
  const { extensions } = repo.layout;
  return extensions.has("submodulepathconfig") && parseBool(extensions.get("submodulepathconfig")!) === true;
};

/** Absolute git directory a submodule has, or will have, inside the superproject. */
export function submoduleGitDir(repo: Repository, name: BStr): BStr {
  if (!managed(repo)) return `${repo.gitDir}/modules/${name}`;
  return join(repo.workTree ?? repo.gitDir, configured(repo, name));
}
/** The same the way messages show it. */
export function shownGitDir(repo: Repository, name: BStr): BStr {
  return managed(repo) ? configured(repo, name) : repo.show(submoduleGitDir(repo, name));
}
function configured(repo: Repository, name: BStr): BStr {
  const dir = repo.config.get(`submodule.${name}.gitdir`);
  if (dir !== null) return dir;
  throw fatal(
    `the 'submodule.${name}.gitdir' config does not exist for module '${name}'. Please ensure it is set, for example by running something like: ` +
      `'git config submodule.${name}.gitdir .git/modules/${name}'. For details see the extensions.submodulePathConfig documentation.`,
  );
}

/** Whether a directory may be used: never one that lies inside the git directory of another submodule. */
function usable(repo: Repository, name: BStr, shown: BStr, report: boolean): boolean {
  if (managed(repo)) {
    if (!/(^|\/)modules\/[^/]*$/.test(shown)) return false;
    return !takenByOther(repo, name, shown);
  }
  const all = submoduleGitDir(repo, name);
  for (let at = name.indexOf("/"); at >= 0; at = name.indexOf("/", at + 1)) {
    const outer = all.slice(0, all.length - name.length + at);
    if (!isGitDir(repo.ctx, outer)) continue;
    if (report) repo.ctx.error(`submodule git dir '${shown}' is inside git dir '${repo.show(outer)}'`);
    return false;
  }
  return true;
}
function takenByOther(repo: Repository, name: BStr, shown: BStr): boolean {
  const fold = repo.config.bool("core.ignorecase", false) ? (s: BStr): BStr => s.toLowerCase() : (s: BStr): BStr => s;
  const own = `submodule.${name}.gitdir`;
  return repo.config.entries.some((e) => {
    if (e.key === own || !e.key.startsWith("submodule.") || !e.key.endsWith(".gitdir") || e.value === null) return false;
    return fold(e.value) === fold(shown) && exists(repo.ctx.fs, join(repo.workTree ?? repo.gitDir, e.value));
  });
}

/** Refuse a git directory that would mix with that of another submodule. */
export function checkGitDir(repo: Repository, name: BStr): void {
  const shown = shownGitDir(repo, name);
  if (usable(repo, name, shown, true)) return;
  repo.ctx.err("hint: enabling extensions.submodulePathConfig might fix the following error, if it's not already enabled.\n");
  throw fatal(`refusing to create/use '${shown}' in another submodule's  git dir.`);
}

const encode = (name: BStr, plain: RegExp): BStr => name.replace(/[^]/g, (c) => (plain.test(c) ? c : `%${c.charCodeAt(0).toString(16).padStart(2, "0")}`));

/** Names for the directory of a submodule, best first. */
function* candidates(repo: Repository, name: BStr): Generator<BStr> {
  yield name;
  yield encode(name, /[A-Za-z0-9_.~-]/);
  yield encode(name, /[a-z0-9_.~-]/);
  for (let i = 0; i < 10; i++) yield name + String(i);
  yield repo.odb.hash("blob", unbin(name));
}

/** With extensions.submodulePathConfig, choose and record the directory of a submodule that has none yet. */
export function recordGitDir(repo: Repository, name: BStr): void {
  if (!managed(repo) || repo.config.get(`submodule.${name}.gitdir`) !== null) return;
  chooseGitDir(repo, name);
}
export function chooseGitDir(repo: Repository, name: BStr): void {
  const base = repo.show(`${repo.gitDir}/modules`);
  for (const c of candidates(repo, name)) {
    const dir = `${base}/${c}`;
    if (c.includes("/") || takenByOther(repo, name, dir)) continue;
    new ConfigFile(repo.ctx, repo.configPath, repo.show(repo.configPath)).set(`submodule.${name}.gitdir`, dir);
    repo.reloadConfig();
    return;
  }
  throw fatal(`no free git directory for submodule '${name}', please set 'submodule.${name}.gitdir'`);
}

/** Record where the submodules are now and turn extensions.submodulePathConfig on. */
export function migrateGitDirs(repo: Repository): void {
  const { ctx } = repo;
  const base = `${repo.gitDir}/modules`;
  if (!isDirectory(ctx.fs, base)) throw fatal(`could not open '${repo.show(base)}/'`);
  const file = new ConfigFile(ctx, repo.configPath, repo.show(repo.configPath));
  for (const e of readDirOrEmpty(ctx.fs, base)) {
    const key = `submodule.${e.name}.gitdir`;
    if (repo.config.has(key) || !isGitDir(ctx, `${base}/${e.name}`)) continue;
    file.set(key, `${repo.show(base)}/${e.name}`);
  }
  file.set("core.repositoryformatversion", "1");
  file.set("extensions.submodulePathConfig", "true");
  repo.reloadConfig();
}
