import type { Repository } from "../repository.js";
import { remotesOf } from "../transport/remote.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { ownConfig, setOwn } from "./edit.js";
import { recordGitDir } from "./gitdir.js";
import type { Gitlink, Names } from "./links.js";
import { isActiveSubmodule, showUpdateStrategy, submodules, type Submodule } from "./modules.js";
import { checkGitFile, forgetOpened, openSubmodule, refuseSymlinks } from "./repo.js";
import { isRelativeUrl, resolveRelativeUrl } from "./url.js";

/** The remote a submodule comes from: the one with the URL that .gitmodules gives, or its default. */
export function submoduleRemote(repo: Repository, path: BStr, sub: Repository): BStr {
  const remotes = remotesOf(sub);
  const url = submodules(repo).byPath(path)?.url ?? null;
  if (url !== null) {
    const wanted = remotes.rewrite(superprojectUrl(repo, url, { quiet: true }));
    const r = remotes.all().find((x) => x.urls[0] === wanted);
    if (r) return r.name;
  }
  return remotes.defaultName().name;
}

/** Resolve a URL from .gitmodules against the superproject's own address. */
export function superprojectUrl(repo: Repository, url: BStr, o: { up?: BStr; quiet?: boolean } = {}): BStr {
  if (!isRelativeUrl(url)) return url;
  const key = `remote.${remotesOf(repo).defaultName().name}.url`;
  let base = repo.config.get(key);
  if (base === null) {
    if (!o.quiet) repo.ctx.warning(`could not look up configuration '${key}'. Assuming this repository is its own authoritative upstream.`);
    base = repo.workTree ?? repo.gitDir;
  }
  return resolveRelativeUrl(base, url, o.up ?? null);
}

/** Copy what .gitmodules says about a submodule into the configuration, where the user can change it. */
export function initSubmodule(repo: Repository, path: BStr, names: Names, quiet: boolean): void {
  const { ctx } = repo;
  const shown = names.show(path);
  const s = submodules(repo).byPath(path);
  if (!s) throw fatal(`No url found for submodule path '${shown}' in .gitmodules`);
  const key = (item: string): BStr => `submodule.${s.name}.${item}`;
  if (!isActiveSubmodule(repo, path)) setOwn(repo, key("active"), "true");
  if (!repo.config.has(key("url"))) {
    if (s.url === null) throw fatal(`No url found for submodule path '${shown}' in .gitmodules`);
    const url = superprojectUrl(repo, s.url);
    setOwn(repo, key("url"), url);
    if (!quiet) ctx.err(`Submodule '${s.name}' (${url}) registered for path '${shown}'\n`);
  }
  if (!repo.config.has(key("update")) && s.update) setOwn(repo, key("update"), showUpdateStrategy(s.update));
  recordGitDir(repo, s.name);
}

/** Bring the configured URL of an active submodule, and of its remote, in line with .gitmodules. */
export function syncSubmodule(repo: Repository, link: Pick<Gitlink, "path">, names: Names, quiet: boolean): boolean {
  if (!isActiveSubmodule(repo, link.path)) return false;
  const s: Submodule | null = submodules(repo).byPath(link.path);
  if (!s) return false;
  const { url } = s;
  const mine = url === null ? "" : superprojectUrl(repo, url, { quiet: true });
  const up = "../".repeat(link.path.split("/").length);
  const theirs = url === null ? "" : superprojectUrl(repo, url, { quiet: true, up });
  refuseSymlinks(repo, link.path);
  if (!quiet) repo.ctx.out(`Synchronizing submodule url for '${names.show(link.path)}'\n`);
  setOwn(repo, `submodule.${s.name}.url`, mine);
  checkGitFile(repo, link.path);
  const sub = openSubmodule(repo, link.path);
  if (!sub) return false;
  ownConfig(sub).set(`remote.${submoduleRemote(repo, link.path, sub)}.url`, theirs);
  forgetOpened(repo);
  return true;
}

