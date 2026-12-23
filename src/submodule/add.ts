import { runGit } from "../cli/nested.js";
import type { Repository } from "../repository.js";
import { isGitlink } from "../platform/types.js";
import { isGitDir } from "../setup.js";
import { remotesOf } from "../transport/remote.js";
import type { BStr } from "../util/bytes.js";
import { ExitError, fatal } from "../util/errors.js";
import { exists, isDirectory } from "../util/fsutil.js";
import { isAbs, isInside, normalizeAbs, resolve } from "../util/paths.js";
import { cloneSubmodule, refuseSymlinks, type CloneOptions } from "./clone.js";
import { editGitmodules, gitmodulesFile, setOwn } from "./edit.js";
import { recordGitDir, submoduleGitDir } from "./gitdir.js";
import { superprojectUrl } from "./init.js";
import { forgetSubmodules, isActiveSubmodule, submodules, validSubmoduleName } from "./modules.js";
import { forgetOpened, openSubmodule, openSubmoduleStore } from "./repo.js";
import { gitInside } from "./run.js";
import { isRelativeUrl } from "./url.js";

export interface AddOptions extends CloneOptions {
  branch: BStr | null;
  force: boolean;
  name: BStr | null;
}

/** Directory that a clone of a URL gets when none is named: its last component. */
function directoryFor(url: BStr): BStr {
  const start = /^[a-z][a-z0-9+.-]*:\/\//i.exec(url)?.[0].length ?? 0;
  const path = url.slice(start).replace(/\/+$/, "").replace(/\/\.git$/, "").replace(/\/+$/, "");
  const last = path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf(":")) + 1).replace(/\.git$/, "");
  if (last === "") throw fatal("No directory name could be guessed.\nPlease specify a directory on the command line", "INVALID_ARGUMENT");
  return last;
}

/** Add a repository as a submodule: get it, check it out, and stage it together with .gitmodules. */
export async function addSubmodule(repo: Repository, url: BStr, place: BStr | null, o: AddOptions): Promise<void> {
  const { ctx } = repo;
  const { fs } = ctx;
  const top = repo.requireWorkTree();
  gitmodulesFile(repo);
  submodules(repo);
  let path = place ?? directoryFor(url);
  if (!isAbs(path)) path = repo.prefix + path;
  let from = url;
  if (isRelativeUrl(url)) {
    if (repo.prefix !== "") throw fatal("Relative path can only be used from the toplevel of the working tree");
    from = superprojectUrl(repo, url, { quiet: true });
  } else if (!url.includes(":") && !isAbs(url)) throw fatal(`repo URL: '${url}' must be absolute or begin with ./|../`);
  path = isAbs(path) ? normalizeAbs(path) : tidy(path);

  // An absolute path stays as it is in messages and in .gitmodules.
  const inside = refuseTracked(repo, path, o.force);
  refuseSymlinks(repo, inside);
  const present = isDirectory(fs, `${top}/${inside}`);
  const existing = present ? openSubmodule(repo, inside) : null;
  if (existing?.head() === null) throw fatal(`'${path}' does not have a commit checked out`);
  if (!o.force) {
    const r = await runGit(ctx, ["add", "--dry-run", "--ignore-missing", "--no-warn-embedded-repo", path], { cwd: top, stderr: "pipe" });
    if (r.status !== 0) {
      ctx.err(r.stderr);
      throw new ExitError(r.status);
    }
  }

  const name = freeName(repo, o.name ?? path, path, o.force);
  if (!validSubmoduleName(name)) throw fatal(`'${name}' is not a valid submodule name`);
  if (present) {
    if (!existing) throw fatal(`'${path}' already exists and is not a valid git repo`);
    ctx.err(`Adding existing repo at '${path}' to the index\n`);
  } else {
    recordGitDir(repo, name);
    announceLeftover(repo, name, path, from, o);
    await cloneSubmodule(repo, name, path, from, o);
    forgetOpened(repo);
    const args: BStr[] = ["checkout", "-f", "-q"];
    if (o.branch !== null) args.push("-B", o.branch, `origin/${o.branch}`);
    const r = await gitInside(repo, inside, args, { stdout: "inherit" });
    if (r.status !== 0) throw fatal(`unable to checkout submodule '${path}'`);
  }
  await register(repo, name, path, url, from, o);
}

/** Fold "." and "..", but keep a ".." that leads out. */
function tidy(p: BStr): BStr {
  const out: BStr[] = [];
  for (const c of p.split("/")) {
    if (c === "" || c === ".") continue;
    if (c === ".." && out.length && out.at(-1) !== "..") out.pop();
    else out.push(c);
  }
  return out.join("/");
}

/** Returns the path as the index would have it. */
function refuseTracked(repo: Repository, path: BStr, force: boolean): BStr {
  const top = repo.requireWorkTree();
  if (path === "") throw fatal("empty string is not a valid pathspec. please use . instead if you meant to match all paths");
  const full = resolve(top, path);
  if (!isInside(top, full)) throw fatal(`${path}: '${path}' is outside repository at '${top}'`);
  const rel = full.slice(top.length + 1);
  const hits = repo.readIndex().entries.filter((e) => e.path === rel || (e.path.startsWith(rel) && e.path[rel.length] === "/"));
  if (hits.length && !force) throw fatal(`'${path}' already exists in the index`);
  if (hits.some((e) => !isGitlink(e.mode))) throw fatal(`'${path}' already exists in the index and is not a submodule`);
  return rel;
}

/** With --force, a name that another path uses gets a number. */
function freeName(repo: Repository, wanted: BStr, path: BStr, force: boolean): BStr {
  const taken = (n: BStr): BStr | null => {
    const s = submodules(repo).byName(n);
    return s && s.path !== path ? (s.path ?? "") : null;
  };
  const other = taken(wanted);
  if (other === null) return wanted;
  if (!force) throw fatal(`submodule name '${wanted}' already used for path '${other}'`);
  let i = 1;
  while (taken(wanted + String(i)) !== null) i++;
  return wanted + String(i);
}

/** A git directory left from an earlier submodule of the same name is only used again on request. */
function announceLeftover(repo: Repository, name: BStr, path: BStr, url: BStr, o: AddOptions): void {
  const dir = submoduleGitDir(repo, name);
  if (!exists(repo.ctx.fs, dir)) return;
  if (o.force) {
    repo.ctx.err(`Reactivating local git directory for submodule '${name}'\n`);
    return;
  }
  const old = isGitDir(repo.ctx, dir) ? openSubmoduleStore(repo, path, name) : null;
  const remotes = old ? remotesOf(old).all().filter((r) => r.urls.length).sort((a, b) => (a.name < b.name ? -1 : 1)) : [];
  if (!old) repo.ctx.err(`fatal: not a git repository: '${repo.show(dir)}'\n`);
  throw fatal(
    `A git directory for '${name}' is found locally with remote(s):\n${remotes.map((r) => `  ${r.name}\t${r.urls[0]}\n`).join("")}` +
      `If you want to reuse this local git directory instead of cloning again from\n  ${url}\n` +
      "use the '--force' option. If the local git directory is not the correct repo\nor you are unsure what this means choose another name with the '--name' option.",
  );
}

async function register(repo: Repository, name: BStr, path: BStr, url: BStr, from: BStr, o: AddOptions): Promise<void> {
  const { ctx } = repo;
  const cwd = repo.requireWorkTree();
  setOwn(repo, `submodule.${name}.url`, from);
  const stage = await runGit(ctx, ["add", "--no-warn-embedded-repo", ...(o.force ? ["--force"] : []), "--", path], { cwd, stdout: "inherit" });
  if (stage.status !== 0) throw fatal(`Failed to add submodule '${path}'`);
  editGitmodules(repo, name, "path", path);
  editGitmodules(repo, name, "url", url);
  if (o.branch !== null) editGitmodules(repo, name, "branch", o.branch);
  const again = await runGit(ctx, ["add", "--force", "--", ".gitmodules"], { cwd, stdout: "inherit" });
  if (again.status !== 0) throw fatal(`Failed to register submodule '${path}'`);
  // submodule.active may cover it already.
  forgetSubmodules(repo);
  if (!repo.config.has("submodule.active") || !isActiveSubmodule(repo, path, name)) setOwn(repo, `submodule.${name}.active`, "true");
}
