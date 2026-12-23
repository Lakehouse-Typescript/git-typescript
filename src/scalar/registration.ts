import { runGit, type NestedResult } from "../cli/nested.js";
import type { Context } from "../context.js";
import { daemonListens } from "../fsmonitor/client.js";
import type { BStr } from "../util/bytes.js";
import type { Enlistment } from "./enlistment.js";
import { canMonitor, configureRepository } from "./settings.js";

/** Run a git command that shares our input and output. */
export const git = (ctx: Context, args: readonly BStr[], cwd: BStr = ctx.cwd): Promise<NestedResult> =>
  runGit(ctx, args, { cwd, stdin: "inherit", stdout: "inherit", stderr: "inherit" });

/** List a repository in the user's settings, or take it off the list. */
async function setListed({ repo, workTree }: Enlistment, listed: boolean): Promise<boolean> {
  const { ctx } = repo;
  const has = (await git(ctx, ["config", "--global", "--get", "--fixed-value", "scalar.repo", workTree], workTree)).status === 0;
  if (has === listed) return true;
  const how = listed ? ["--add", "--no-fixed-value"] : ["--unset", "--fixed-value"];
  return (await git(ctx, ["config", "--global", ...how, "scalar.repo", workTree], workTree)).status === 0;
}

export async function setMaintenance({ repo, workTree }: Enlistment, on: boolean): Promise<boolean> {
  return (await git(repo.ctx, on ? ["maintenance", "start"] : ["maintenance", "unregister", "--force"], workTree)).status === 0;
}

/** Add an enlistment to the list, configure it and have it maintained. */
export async function register(e: Enlistment, maintain = true): Promise<boolean> {
  const { repo, workTree } = e;
  const { ctx } = repo;
  if (!(await setListed(e, true))) return complain(ctx, "could not add enlistment");
  if (!configureRepository(repo)) return complain(ctx, "could not set recommended config");
  if (maintain && !(await setMaintenance(e, true))) ctx.warning("could not toggle maintenance");
  const watch = canMonitor(repo) && repo.config.bool("core.fsmonitor", false) && !daemonListens(repo);
  if (watch && (await git(ctx, ["fsmonitor--daemon", "start"], workTree)).status !== 0) return complain(ctx, "could not start the FSMonitor daemon");
  return true;
}

export async function unregister(e: Enlistment): Promise<boolean> {
  const { ctx } = e.repo;
  const stopped = (await setMaintenance(e, false)) || complain(ctx, "could not turn off maintenance");
  const removed = (await setListed(e, false)) || complain(ctx, "could not remove enlistment");
  return stopped && removed;
}

/** Forget an enlistment whose repository is gone. */
export async function forget(ctx: Context, workTree: BStr): Promise<boolean> {
  let ok = true;
  for (const key of ["scalar.repo", "maintenance.repo"]) {
    const { status } = await git(ctx, ["config", "--global", "--unset", "--fixed-value", key, workTree]);
    if (status !== 0 && status !== NOT_THERE) ok = false;
  }
  return ok;
}
/** `git config --unset` found nothing. */
const NOT_THERE = 5;

export function complain(ctx: Context, what: BStr): false {
  ctx.error(what);
  return false;
}
