import type { Config } from "../config/config.js";
import { checkSettings } from "../config/check.js";
import type { Context } from "../context.js";
import { Repository } from "../repository.js";
import { protectedConfig } from "../setup.js";
import type { BStr } from "../util/bytes.js";
import { adviceColor } from "../util/advice.js";
import { ExitError, fatal, GitError } from "../util/errors.js";
import { PipeClosed } from "../util/io.js";
import { Invocation, type CommandFn } from "./command.js";
import { isCompletionRequest, isUsageRequest } from "./options.js";
import { choosePager, startPager, type PagerHandle } from "./pager.js";
import { COMMANDS } from "./registry.js";

export interface RunOptions {
  /** From -p (true), -P (false), or neither. */
  pager?: boolean | null;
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

/** Run a built-in command inside this process, sharing its surroundings. Failures come back as a status. */
export async function runBuiltin(ctx: Context, name: string, args: BStr[], opts: RunOptions = {}): Promise<number> {
  const spec = COMMANDS[name];
  if (!spec) throw new GitError("NOT_FOUND", `'${name}' is not a git command`);
  let pager: PagerHandle | null = null;
  const out = ctx.stdout;
  let status = 0;
  try {
    const help = isUsageRequest(args);
    const completion = isCompletionRequest(args);
    let repo: Repository | null = opts.repo ?? null;
    if (!repo && spec.setup !== "none") repo = Repository.discover(ctx, { gently: help || completion || spec.setup === "maybe", enter: true });
    // Where settings are repaired, they may be wrong.
    if (repo && !opts.repo && !help && !completion && name !== "config") checkSettings(ctx, repo.config);
    ctx.signLocks = () => repo?.config.bool("core.lockfilepid", false) ?? false;
    ctx.hintColor = () => adviceColor(ctx, repo?.config ?? protectedConfig(ctx));
    if (repo && ctx.env["GIT_PREFIX"] === undefined) ctx.env["GIT_PREFIX"] = repo.prefix;
    if (repo?.workTree) ctx.trace.repo(repo.workTree);
    let want = opts.pager ?? null;
    const wish = (): boolean | null => (spec.setup === "none" ? null : pagerConfig(ctx, repo, name));
    if (want === null && !spec.ownPager && !help) want = wish();
    const page = (): void => {
      if (want !== true || pager) return;
      const cmd = choosePager(ctx, repo?.config ?? protectedConfig(ctx), typeof pagerOverride.get(ctx) === "string" ? (pagerOverride.get(ctx) as BStr) : null);
      if (cmd !== null) pager = startPager(ctx, cmd);
    };
    page();
    if (spec.workTree && !help && !completion && repo && repo.workTree === null) throw fatal("this operation must be run in a work tree", "INVALID_ARGUMENT");
    ctx.trace.command(name);
    const mod = await spec.load();
    const f = mod[spec.fn] as CommandFn | undefined;
    if (!f) throw new GitError("UNSUPPORTED", `'${name}' is not available yet`);
    status = (await f(new Invocation(ctx, name, args, repo, (fallback) => {
      want ??= wish() ?? fallback;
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
  if (pager) {
    await (pager as PagerHandle).finish();
    ctx.stdout = out;
  }
  return status;
}

const pagerOverride = new WeakMap<Context, BStr | null>();

/** pager.<cmd>: a boolean, or the program to use. */
export function pagerConfig(ctx: Context, repo: Repository | null, name: string): boolean | null {
  const e = (repo?.config ?? protectedConfig(ctx)).entry(`pager.${name}`);
  if (!e) return null;
  const v = e.value;
  if (v === null || /^(true|yes|on|1)$/i.test(v)) return true;
  if (/^(false|no|off|0|)$/i.test(v)) return false;
  pagerOverride.set(ctx, v);
  return true;
}
export { pagerOverride };
