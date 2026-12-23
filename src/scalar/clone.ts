import { runGit } from "../cli/nested.js";
import type { Context } from "../context.js";
import { defaultBranch } from "../init.js";
import { protectedConfig } from "../setup.js";
import type { BStr } from "../util/bytes.js";
import { fatal, GitError } from "../util/errors.js";
import { isDirectory } from "../util/fsutil.js";
import { enlistmentAt } from "./enlistment.js";
import { complain, git, register } from "./registration.js";
import { configureRepository } from "./settings.js";

export interface CloneOptions {
  branch: BStr | null;
  /** All files in the work tree, not only those at the top. */
  full: boolean;
  singleBranch: boolean;
  /** Put the work tree into "src". */
  src: boolean;
  tags: boolean;
  maintenance: boolean;
}

/** Name of the directory for a clone, from the last part of the URL. */
function nameFrom(url: BStr): BStr {
  const name = /\/([^/]+)$/.exec(url.replace(/\/+$/, "").replace(/\.git$/, "").replace(/\/+$/, ""))?.[1];
  if (name === undefined) throw fatal(`cannot deduce worktree name from '${url}'`);
  return name;
}

/** Clone without file contents and with most of the work tree left out, then register the result. */
export async function clone(ctx: Context, url: BStr, directory: BStr | null, o: CloneOptions): Promise<boolean> {
  const enlistment = directory ?? nameFrom(url);
  if (isDirectory(ctx.fs, ctx.abs(enlistment))) throw fatal(`directory '${enlistment}' exists already`);
  const dir = o.src ? `${enlistment}/src` : enlistment;
  const first = o.branch ?? defaultBranch(ctx, protectedConfig(ctx), true);
  if ((await git(ctx, ["-c", `init.defaultBranch=${first}`, "init", "--", dir])).status !== 0) return false;

  const e = enlistmentAt(ctx, ctx.abs(dir));
  const { repo, workTree } = e;
  const inside = repo.ctx;
  const branch = o.branch ?? (await remoteBranch(inside, url, workTree)) ?? (await localBranch(inside, workTree));
  const file = repo.configFile;
  try {
    file.set("remote.origin.url", url);
    file.set("remote.origin.fetch", o.singleBranch ? `+refs/heads/${branch}:refs/remotes/origin/${branch}` : "+refs/heads/*:refs/remotes/origin/*");
    file.set("remote.origin.promisor", "true");
    file.set("remote.origin.partialCloneFilter", "blob:none");
    if (!o.tags) file.set("remote.origin.tagOpt", "--no-tags");
  } catch (f) {
    if (!(f instanceof GitError)) throw f;
    ctx.error(f.message);
    return complain(ctx, `could not configure remote in '${dir}'`);
  }
  repo.reloadConfig();
  if (!o.full && (await git(inside, ["sparse-checkout", "init", "--cone"], workTree)).status !== 0) return false;
  repo.reloadConfig();
  if (!configureRepository(repo)) return complain(ctx, `could not configure '${dir}'`);

  const fetch = ["fetch", "--quiet", ctx.stderr.isTTY ? "--progress" : "--no-progress", "origin", ...(o.tags ? [] : ["--no-tags"])];
  if ((await git(inside, fetch, workTree)).status !== 0) {
    ctx.warning("partial clone failed; attempting full clone");
    file.unset("remote.origin.promisor");
    file.unset("remote.origin.partialCloneFilter");
    if ((await git(inside, fetch, workTree)).status !== 0) return false;
  }
  file.set(`branch.${branch}.remote`, "origin");
  file.set(`branch.${branch}.merge`, `refs/heads/${branch}`);
  if ((await git(inside, ["checkout", "-f", "-t", `origin/${branch}`], workTree)).status !== 0) return false;
  repo.reloadConfig();
  return register(e, o.maintenance);
}

/** The branch that HEAD of the remote repository names. */
async function remoteBranch(ctx: Context, url: BStr, cwd: BStr): Promise<BStr | null> {
  const r = await runGit(ctx, ["ls-remote", "--symref", url, "HEAD"], { cwd, stderr: "inherit" });
  const found = r.status === 0 ? /^ref: refs\/heads\/([^\t]*)\tHEAD$/m.exec(r.stdout)?.[1] : undefined;
  if (found === undefined) ctx.warning("failed to get default branch name from remote; using local default");
  return found ?? null;
}

async function localBranch(ctx: Context, cwd: BStr): Promise<BStr> {
  const r = await runGit(ctx, ["symbolic-ref", "--short", "HEAD"], { cwd, stderr: "inherit" });
  if (r.status !== 0) throw fatal("failed to get default branch name");
  return r.stdout.trim();
}
