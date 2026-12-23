import { parseBool } from "../config/config.js";
import type { Index } from "../index/index.js";
import type { MonitorState } from "../index/monitor.js";
import { S_IFGITLINK, S_IFMT } from "../platform/types.js";
import type { Repository } from "../repository.js";
import { bin, type BStr } from "../util/bytes.js";
import { askDaemon } from "../fsmonitor/client.js";
import { monitorObstacle } from "../fsmonitor/place.js";

/** core.fsmonitor: the program to ask, true for our own daemon, null for nothing. */
export function monitorSetting(repo: Repository): BStr | true | null {
  const { config, ctx } = repo;
  if (!config.has("core.fsmonitor")) return null;
  const on = parseBool(config.get("core.fsmonitor") ?? "true");
  if (on !== null) return on || null;
  return config.path("core.fsmonitor", ctx) || null;
}

/** Our daemon does not work everywhere. */
function usable(repo: Repository, how: BStr | true | null): BStr | true | null {
  const obstacle = how === true ? monitorObstacle(repo) : null;
  if (obstacle === null) return how;
  if (!complained.has(repo)) repo.ctx.warning(obstacle);
  complained.add(repo);
  return null;
}
const complained = new WeakSet<Repository>();

/** Changes since the last time. Null paths: anything may have changed. */
export interface MonitorAnswer {
  token: BStr;
  paths: BStr[] | null;
}

/** Have an index ask the file system monitor when there is one, or else forget about it. */
export function followMonitor(repo: Repository, ix: Index): void {
  const how = repo.workTree === null ? null : usable(repo, monitorSetting(repo));
  if (how !== null) ix.pendingMonitor = () => ask(repo, ix, how);
  else if (ix.monitor !== null) {
    ix.monitor = null;
    ix.cacheChanged = true;
  }
}

/**
 * Find out what changed since the index was written. Entries that are not
 * mentioned count as up to date without another look.
 */
function ask(repo: Repository, ix: Index, how: BStr | true): void {
  const { ctx } = repo;
  const known = !!ix.monitor?.token;
  const since = ix.monitor?.token ?? now(repo);
  const answer = how === true ? fromDaemon(repo, since) : fromHook(repo, how, since);
  const { token, paths } = answer;
  ix.monitor = { token, complete: known && paths !== null };
  ctx.trace.region("fsmonitor", "apply_results", () => {
    if (paths) {
      if (known) for (const p of paths) changed(ix, p);
      ctx.trace.data("fsmonitor", "apply_count", paths.length);
    }
    if (ix.monitor!.complete) {
      for (const e of ix.entries) if (e.fsmonitorValid && (e.mode & S_IFMT) !== S_IFGITLINK) e.upToDate = true;
      return;
    }
    for (const e of ix.entries) e.fsmonitorValid = false;
    const { untracked } = ix;
    if (untracked) untracked.doubtful = true;
  });
}

/** The state of an index that was never compared with a monitor's list. */
export const freshMonitor = (repo: Repository): MonitorState => ({ token: now(repo), complete: false });

function now(repo: Repository): BStr {
  const ms = repo.ctx.platform.now();
  return String(BigInt(Math.floor(ms * 1000)) * 1000n);
}

/** A path was reported; with a slash, or when it is a directory, everything below it as well. */
function changed(ix: Index, reported: BStr): void {
  const path = reported.endsWith("/") ? reported.slice(0, -1) : reported;
  const { entries } = ix;
  let i = ix.find(path);
  if (i < 0) i = ~i;
  for (; entries[i]?.path === path; i++) entries[i]!.fsmonitorValid = false;
  i = ix.find(path + "/");
  for (i = i < 0 ? ~i : i; entries[i]?.path.startsWith(path + "/"); i++) entries[i]!.fsmonitorValid = false;
  if (!/(^|\/)\.git(\/|$)/.test(path)) ix.untracked?.forget(path, true);
}

function fromDaemon(repo: Repository, since: BStr): MonitorAnswer {
  const answer = askDaemon(repo, since);
  const nul = answer?.indexOf("\0") ?? -1;
  if (nul < 0) return { token: since, paths: null };
  return { token: answer!.slice(0, nul), paths: split(repo, answer!.slice(nul + 1), "fsm_client") };
}

function fromHook(repo: Repository, hook: BStr, since: BStr): MonitorAnswer {
  const { ctx, config } = repo;
  let version = config.int("core.fsmonitorhookversion");
  if (version !== null && version !== 1 && version !== 2) {
    ctx.warning(`Invalid hook version '${version}' in core.fsmonitorhookversion. Must be 1 or 2.`);
    version = null;
  }
  const everything = (token: BStr): MonitorAnswer => ({ token, paths: null });
  if (version !== 1) {
    const out = run(repo, hook, 2, since);
    if (out !== null) {
      const nul = out.indexOf("\0");
      const token = nul < 0 ? out : out.slice(0, nul);
      if (token === "") ctx.warning("Empty last update token.");
      return token === "" ? everything("") : { token, paths: split(repo, nul < 0 ? "" : out.slice(nul + 1)) };
    }
    if (version === 2) return everything("");
  }
  const before = now(repo);
  const out = run(repo, hook, 1, since);
  return { token: before, paths: out === null ? null : split(repo, out) };
}

function split(repo: Repository, list: BStr, who = "fsm_hook"): BStr[] | null {
  if (list.startsWith("/")) {
    repo.ctx.trace.data(who, "query/trivial-response", 1);
    return null;
  }
  return list.split("\0").filter((p) => p !== "");
}

function run(repo: Repository, hook: BStr, version: number, since: BStr): BStr | null {
  const { ctx } = repo;
  if (!ctx.canSpawn) return null;
  return ctx.trace.region("fsm_hook", "query", () => {
    const r = ctx.run([hook, String(version), since], { cwd: repo.requireWorkTree(), shell: true });
    if (r.error !== undefined) ctx.cannotRun(hook, r.error);
    const failed = r.error !== undefined || r.status !== 0;
    ctx.trace.data("fsm_hook", failed ? "query/failed" : "query/response-length", failed ? 1 : r.stdout.length);
    return failed ? null : bin(r.stdout);
  });
}
