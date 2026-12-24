import type { Config } from "../config/config.js";
import { checkSettings } from "../config/check.js";
import type { Context } from "../context.js";
import { Repository } from "../repository.js";
import { protectedConfig } from "../setup.js";
import type { BStr } from "../util/bytes.js";
import { adviceColor } from "../util/advice.js";
import { ExitError, GitError } from "../util/errors.js";
import { PipeClosed } from "../util/io.js";
import { Invocation, type CommandFn } from "./command.js";
import { isCompletionRequest, isUsageRequest } from "./options.js";
import { Paging } from "./pager.js";
import { COMMANDS } from "./registry.js";

export interface RunOptions {
  /** From -p (true), -P (false), or neither. */
  paging?: Paging;
  /** Reuse an open repository instead of looking for one. */
  repo?: Repository;
}

/** Turn whatever a command threw into messages and an exit status. */
export function reportFailure(ctx: Context, e: unknown): number {
  if (e instanceof PipeClosed) return 141;
  if (e instanceof ExitError) return e.status;
  ctx.lastError = e instanceof Error ? e : null;
  if (e instanceof GitError) {
    ctx.trace.error(e.message);
    try {
      ctx.stdout.flush();
    } catch {
      // the message matters more
    }
    if (e.detail !== null) ctx.error(e.detail);
    ctx.report("fatal: ", e.message);
    if (e.advice !== null) ctx.hint(e.advice);
    return e.exitCode;
  }
  const detail = e instanceof Error ? (ctx.env["GIT_TS_DEBUG"] ? (e.stack ?? e.message) : e.message) : String(e);
  ctx.report("fatal: ", detail);
  return 128;
}

/** All settings that apply here, inside a repository or not. */
export function userConfig(ctx: Context): { config: Config; repo: Repository | null } {
  let repo: Repository | null = null;
  try {
    repo = Repository.discover(ctx, { gently: true, ignoreFormat: true });
  } catch (e) {
    if (!(e instanceof GitError)) throw e;
  }
  return { config: repo?.config ?? protectedConfig(ctx), repo };
}

/** Tell where the repository was found, for GIT_TRACE_SETUP. */
function traceSetup({ ctx, workTree, prefix, layout, shownCommonDir }: Repository): void {
  if (workTree !== null) ctx.trace.repo(workTree);
  if (!ctx.trace.enabled("SETUP")) return;
  const facts = {
    git_dir: layout.shownGitDir,
    git_common_dir: shownCommonDir,
    worktree: workTree,
    cwd: workTree !== null && layout.prefix !== null ? workTree : ctx.cwd,
    prefix: prefix || null,
  };
  for (const [name, value] of Object.entries(facts)) ctx.trace.log("SETUP", `setup: ${name}: ${value ?? "(null)"}`);
}

/** Commands that read the index or objects whatever they are asked. */
const READS_STORAGE = new Set("am apply check-attr fetch fmt-merge-msg pack-refs read-tree rebase refs sparse-checkout stash switch".split(" "));
/** Commands that never look at settings for objects and the index. */
const PLAIN_STORAGE = new Set("commit-graph count-objects hash-object multi-pack-index replace".split(" "));

/** Run a built-in command inside this process, sharing its surroundings. Failures come back as a status. */
export async function runBuiltin(ctx: Context, name: string, args: BStr[], opts: RunOptions = {}): Promise<number> {
  const spec = COMMANDS[name];
  if (!spec) throw new GitError("NOT_FOUND", `'${name}' is not a git command`);
  const paging = opts.paging ?? new Paging(ctx);
  let status = 0;
  try {
    const help = isUsageRequest(args);
    const completion = isCompletionRequest(args);
    let repo: Repository | null = opts.repo ?? null;
    if (!repo && spec.setup !== "none") repo = Repository.discover(ctx, { gently: help || completion || spec.setup === "maybe", enter: true });
    // Where settings are repaired, they may be wrong.
    if (repo && !opts.repo && !help && !completion && name !== "config") {
      checkSettings(ctx, repo.config, name);
      if (READS_STORAGE.has(name)) repo.checkStorage();
      else if (PLAIN_STORAGE.has(name)) repo.skipStorageCheck();
    }
    ctx.signLocks = () => repo?.config.bool("core.lockfilepid", false) ?? false;
    ctx.hintColor = () => adviceColor(ctx, repo?.config ?? protectedConfig(ctx));
    if (repo && ctx.env["GIT_PREFIX"] === undefined) ctx.env["GIT_PREFIX"] = repo.prefix;
    if (repo && repo.workTree !== null && ctx.env["GIT_WORK_TREE"] && ctx.cwd !== repo.workTree) {
      // Programs start at the top of the work tree, where relative paths would name something else.
      ctx.env["GIT_DIR"] = repo.gitDir;
      ctx.env["GIT_WORK_TREE"] = repo.workTree;
    }
    if (repo) traceSetup(repo);
    const page = (): void => paging.apply(() => repo?.config ?? userConfig(ctx).config);
    const consult = (): void => {
      if (spec.setup !== "none") paging.consult(repo?.config ?? protectedConfig(ctx), name);
    };
    if (!spec.ownPager && !help) consult();
    page();
    if (spec.workTree && !help && !completion) repo?.enterWorkTree();
    ctx.trace.command(name);
    const mod = await spec.load();
    const f = mod[spec.fn] as CommandFn | undefined;
    if (!f) throw new GitError("UNSUPPORTED", `'${name}' is not available yet`);
    status = (await f(new Invocation(ctx, name, args, repo, (fallback) => {
      consult();
      paging.want ??= fallback;
      page();
    }))) ?? 0;
    ctx.stdout.flush();
  } catch (e) {
    status = reportFailure(ctx, e);
    try {
      ctx.stdout.flush();
    } catch (f) {
      if (f instanceof PipeClosed && status === 0) status = 141;
    }
  }
  await paging.end();
  return status;
}

