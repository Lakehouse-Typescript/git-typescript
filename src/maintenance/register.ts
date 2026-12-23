import { Config, type ConfigEntry } from "../config/config.js";
import { ConfigFile, type ValueTest } from "../config/edit.js";
import type { Repository } from "../repository.js";
import { userConfigFile } from "../setup.js";
import { isAbs } from "../util/paths.js";
import type { BStr } from "../util/bytes.js";
import { fatal, GitError } from "../util/errors.js";

/** The list of repositories that are looked after regularly. */

const KEY = "maintenance.repo";

const placeOf = (repo: Repository): BStr => repo.workTree ?? repo.gitDir;

function isListed(repo: Repository, entries: readonly ConfigEntry[], place: BStr): boolean {
  const listed = entries.filter((e) => e.key === KEY);
  if (listed.every((e) => e.value !== null)) return listed.some((e) => e.value === place);
  repo.ctx.error(`missing value for '${KEY}'`);
  return false;
}

/** `file` as the user named it, or their own settings. */
function listFile(repo: Repository, file: BStr | null): ConfigFile {
  const { path, shown } = file === null ? userConfigFile(repo.ctx) : { path: isAbs(file) ? file : `${repo.top}/${file}`, shown: file };
  return new ConfigFile(repo.ctx, path, shown);
}

function edit(repo: Repository, what: string, place: BStr, change: () => boolean): void {
  try {
    if (change()) return;
  } catch (e) {
    if (!(e instanceof GitError)) throw e;
    if (e.detail !== null) repo.ctx.error(e.detail);
    repo.ctx.error(e.message);
  }
  throw fatal(`unable to ${what} '${KEY}' value of '${place}'`, "CONFIG_INVALID");
}

export function register(repo: Repository, file: BStr | null): void {
  const { config, configFile } = repo;
  const place = placeOf(repo);
  // From now on the schedule decides, not commands that happen to run.
  configFile.set("maintenance.auto", "false");
  if (config.get("maintenance.strategy") === null) configFile.set("maintenance.strategy", "incremental");
  if (isListed(repo, config.entries, place)) return;
  const list = listFile(repo, file);
  edit(repo, "add", place, () => list.edit(KEY, place, { append: true }) === "ok");
}

export function unregister(repo: Repository, file: BStr | null, force: boolean): void {
  const place = placeOf(repo);
  let { entries } = repo.config;
  if (file !== null) {
    const own = new Config();
    const { path, shown } = listFile(repo, file);
    own.loadFile({ scope: "command", path, shown }, repo.ctx, null);
    entries = own.entries;
  }
  if (!isListed(repo, entries, place)) {
    if (force) return;
    throw fatal(`repository '${place}' is not registered`, "NOT_FOUND");
  }
  const match: ValueTest = (v) => v === place;
  const list = listFile(repo, file);
  edit(repo, "unset", place, () => list.edit(KEY, null, { match, all: true }) === "ok" || force);
}
