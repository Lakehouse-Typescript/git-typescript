import type { EditOptions } from "../config/edit.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { ExitError, fatal, GitError } from "../util/errors.js";
import { posixRegExp, usesUtf8 } from "../util/regex.js";
import { remotesOf, type Remote } from "../transport/remote.js";

/** Change one setting of the repository; null takes it away. */
export function changeSetting(repo: Repository, key: BStr, value: BStr | null, o: EditOptions = {}): void {
  const failed = (cause?: unknown): GitError => {
    const what = value === null ? `could not unset '${key}'` : `could not set '${key}' to '${value}'`;
    return new GitError("CONFIG_INVALID", what, cause instanceof GitError ? { cause, detail: cause.message } : {});
  };
  let status: string;
  try {
    status = repo.configFile.edit(key, value, o);
  } catch (e) {
    throw e instanceof GitError ? failed(e) : e;
  }
  if (status === "multiple") repo.ctx.warning(`${key} has multiple values`);
  if (status !== "ok") throw failed();
}

/** A remote that is set up; status 2 when there is none. */
export function knownRemote(repo: Repository, name: BStr, ending = `No such remote '${name}'`): Remote {
  const r = remotesOf(repo).get(name);
  if (r?.local) return r;
  repo.ctx.error(ending, "NOT_FOUND");
  throw new ExitError(2);
}

export interface TrackOptions {
  branches: readonly BStr[];
  mirror: boolean;
  /** Keep what is there already. */
  add: boolean;
}

/** Have a remote fetch certain branches. False when there was nothing to replace. */
export function trackBranches(repo: Repository, name: BStr, o: TrackOptions): boolean {
  const key = `remote.${name}.fetch`;
  if (!o.add) {
    try {
      if (repo.configFile.edit(key, null, { all: true }) !== "ok") return false;
    } catch (e) {
      if (!(e instanceof GitError)) throw e;
      repo.ctx.error(e.message);
      return false;
    }
  }
  for (const b of o.branches) changeSetting(repo, key, o.mirror ? `+refs/${b}:refs/${b}` : `+refs/heads/${b}:refs/remotes/${name}/${b}`, { append: true });
  return true;
}

export interface UrlChange {
  push: boolean;
  how: "set" | "add" | "delete";
  url: BStr;
  /** Pattern for the address to replace. */
  old: BStr | null;
}

export function changeUrl(repo: Repository, remote: Remote, o: UrlChange): void {
  const key = `remote.${remote.name}.${o.push ? "pushurl" : "url"}`;
  if (o.how === "add") return changeSetting(repo, key, o.url, { append: true });
  if (o.how === "set" && o.old === null) return changeSetting(repo, key, o.url, { untraced: true });
  const pattern = o.how === "delete" ? o.url : o.old!;
  const re = compile(pattern, usesUtf8(repo.ctx.env));
  const all = o.push ? remote.pushUrls : remote.urls;
  const hits = all.filter((u) => re.test(u)).length;
  if (o.how === "set" && !hits) throw fatal(`No such URL found: ${o.old}`, "NOT_FOUND");
  if (o.how === "delete" && !o.push && hits === all.length) throw fatal("Will not delete all non-push URLs", "INVALID_ARGUMENT");
  const match = (v: BStr | null): boolean => re.test(v ?? "");
  if (o.how === "set") changeSetting(repo, key, o.url, { match });
  else changeSetting(repo, key, null, { match, all: true });
}

function compile(pattern: BStr, utf8: boolean): RegExp {
  try {
    return posixRegExp(pattern, { extended: true, utf8 });
  } catch {
    throw fatal(`Invalid old URL pattern: ${pattern}`, "INVALID_ARGUMENT");
  }
}
