import { badVariable, parseBool, parseInteger, type Config, type ConfigEntry } from "./config/config.js";
import type { Context } from "./context.js";
import type { Repository } from "./repository.js";
import type { BStr } from "./util/bytes.js";
import { fatal } from "./util/errors.js";
import { isAbs, join } from "./util/paths.js";

/** Events that git itself knows. */
export const HOOK_EVENTS = new Set([
  "applypatch-msg", "pre-applypatch", "post-applypatch", "pre-commit", "pre-merge-commit", "prepare-commit-msg", "commit-msg", "post-commit", "pre-rebase",
  "post-checkout", "post-merge", "pre-push", "pre-receive", "update", "proc-receive", "post-receive", "post-update", "reference-transaction", "push-to-checkout",
  "pre-auto-gc", "post-rewrite", "sendemail-validate", "fsmonitor-watchman", "p4-changelist", "p4-prepare-changelist", "p4-post-changelist", "p4-pre-submit", "post-index-change",
]);

/** These touch the message file, the index or the work tree, so configuration cannot make them run side by side. */
const SERIAL = new Set(["applypatch-msg", "prepare-commit-msg", "commit-msg", "pre-commit", "post-checkout", "push-to-checkout", "post-commit"]);

/** Where hooks are looked up; without a repository only configured ones exist. */
export interface HookHost {
  ctx: Context;
  config: Config;
  repo: Repository | null;
}

export interface Hook {
  /** Friendly name; null for the script in the hooks directory. */
  name: BStr | null;
  /** Shell command, or path of the script. */
  command: BStr;
  /** The script's path in the words of core.hooksPath, when that is relative. */
  given?: BStr;
  scope: BStr;
  disabled: boolean;
  parallel: boolean;
}

interface Named {
  command: ConfigEntry | null;
  enabled: boolean;
  parallel: boolean;
}

interface HookConfig {
  named: Map<BStr, Named>;
  /** Friendly names per event, in the order of the configuration. */
  events: Map<BStr, Map<BStr, ConfigEntry>>;
  /** Names with "enabled" switched off, for events. */
  off: Set<BStr>;
  jobs: number | null;
  eventJobs: Map<BStr, number>;
}

const cache = new WeakMap<Config, HookConfig>();

function hookConfig(host: HookHost): HookConfig {
  let h = cache.get(host.config);
  if (!h) cache.set(host.config, (h = parse(host.ctx, host.config)));
  return h;
}

function parse(ctx: Context, config: Config): HookConfig {
  const h: HookConfig = { named: new Map(), events: new Map(), off: new Set(), jobs: null, eventJobs: new Map() };
  const friendly = new Set<BStr>();
  const jobs: { name: BStr; count: number }[] = [];
  const at = (name: BStr): Named => {
    let n = h.named.get(name);
    if (!n) h.named.set(name, (n = { command: null, enabled: true, parallel: false }));
    return n;
  };
  const text = (e: ConfigEntry): BStr => {
    if (e.value !== null) return e.value;
    ctx.error(`missing value for '${e.key}'`);
    throw badVariable(e);
  };
  const count = (e: ConfigEntry): number | null => {
    const n = parseInteger(e.value ?? "");
    if (typeof n === "string") ctx.warning(`${e.key} must be an integer, ignoring: '${e.value ?? ""}'`);
    else if (n < -1 || n === 0) ctx.warning(`${e.key} must be a positive integer or -1, ignoring: '${e.value}'`);
    else return n === -1 ? ctx.platform.cpus() : n;
    return null;
  };
  for (const e of config.entries) {
    if (!e.key.startsWith("hook.")) continue;
    const dot = e.key.lastIndexOf(".");
    const variable = e.key.slice(dot + 1);
    if (dot === 4) {
      if (variable === "jobs") h.jobs = count(e) ?? h.jobs;
      continue;
    }
    const name = e.key.slice(5, dot);
    switch (variable) {
      case "event": {
        const event = text(e);
        friendly.add(name);
        if (event === "") {
          for (const l of h.events.values()) l.delete(name);
          break;
        }
        if (HOOK_EVENTS.has(name)) throw fatal(`hook friendly-name '${name}' collides with a known event name; please choose a different friendly-name`, "CONFIG_INVALID");
        if (event === name) ctx.warning(`hook friendly-name '${name}' is the same as its event; this may cause ambiguity with hook.${name}.enabled`);
        at(name);
        let l = h.events.get(event);
        if (!l) h.events.set(event, (l = new Map()));
        // The last mention decides the place.
        l.delete(name);
        l.set(name, e);
        break;
      }
      case "command":
        text(e);
        friendly.add(name);
        at(name).command = e;
        break;
      case "enabled": {
        const on = parseBool(e.value);
        if (on === null) break;
        at(name).enabled = on;
        if (on) h.off.delete(name);
        else h.off.add(name);
        break;
      }
      case "parallel": {
        const on = parseBool(e.value);
        friendly.add(name);
        if (on === null) ctx.warning(`${e.key} must be a boolean, ignoring: '${e.value}'`);
        else at(name).parallel = on;
        break;
      }
      case "jobs": {
        const n = count(e);
        if (n !== null) jobs.push({ name, count: n });
        break;
      }
    }
  }
  for (const j of jobs) {
    if (friendly.has(j.name)) {
      ctx.warning(`hook.${j.name}.jobs is set but '${j.name}' looks like a hook friendly-name, not an event name; hook.<event>.jobs uses the event name (e.g. hook.post-receive.jobs), so this setting will be ignored`);
    } else h.eventJobs.set(j.name, j.count);
  }
  for (const l of h.events.values()) {
    for (const name of l.keys()) {
      const n = h.named.get(name)!;
      if (n.command === null && n.enabled) throw fatal(`'hook.${name}.command' must be configured or 'hook.${name}.event' must be removed; aborting.`, "CONFIG_INVALID");
    }
  }
  // A name that belongs to a hook switches that hook only.
  for (const name of friendly) h.off.delete(name);
  return h;
}

/** Path of the runnable script for an event in the hooks directory, or null. */
export function hookScript(host: HookHost, event: BStr): BStr | null {
  const { ctx, config, repo } = host;
  const dir = config.path("core.hookspath", ctx);
  if (dir === null && !repo) return null;
  const base = dir === null ? repo!.commonDir + "/hooks" : isAbs(dir) ? dir : join(repo?.workTree ?? ctx.cwd, dir);
  const path = `${base}/${event}`;
  const st = ctx.fs.stat(path);
  if (!st || (st.mode & 0o170000) === 0o040000) return null;
  if (!ctx.fs.access(path, 1)) {
    if (!ctx.ignoredHooks.has(event) && config.bool("advice.ignoredhook", true)) {
      ctx.ignoredHooks.add(event);
      ctx.hint(`The '${repo && path.startsWith(repo.gitDir) ? repo.show(path) : path}' hook was ignored because it's not set as executable.\nYou can disable this warning with \`git config set advice.ignoredHook false\`.`);
    }
    return null;
  }
  return path;
}

/** Everything set up for an event, switched off or not: configured commands first, then the script. */
export function listHooks(host: HookHost, event: BStr): Hook[] {
  const out: Hook[] = [];
  const h = hookConfig(host);
  for (const [name, entry] of h.events.get(event) ?? []) {
    const n = h.named.get(name)!;
    if (n.command === null) host.ctx.warning(`disabled hook '${name}' has no command configured`);
    out.push({ name, command: n.command?.value ?? "", scope: entry.scope, disabled: !n.enabled, parallel: n.parallel });
  }
  const script = hookScript(host, event);
  if (script !== null) {
    const dir = host.config.path("core.hookspath", host.ctx);
    out.push({ name: null, command: script, ...(dir !== null && !isAbs(dir) ? { given: `${dir}/${event}` } : {}), scope: "", disabled: false, parallel: true });
  }
  return out;
}

export function eventDisabled(host: HookHost, event: BStr): boolean {
  return hookConfig(host).off.has(event);
}

/** Whether running the event would run anything. */
export function hookExists(host: HookHost, event: BStr): boolean {
  return !eventDisabled(host, event) && listHooks(host, event).some((x) => !x.disabled);
}

/** How many of these hooks may run at once. `asked` comes from the command line and overrules the hooks' own settings. */
export function hookJobs(host: HookHost, event: BStr, all: readonly Hook[], asked: number | null = null): number {
  if (asked !== null && asked !== 0) {
    const n = asked < 0 ? host.ctx.platform.cpus() : asked;
    if (n > 1) for (const x of all) if (!x.parallel) host.ctx.warning(`hook '${x.name}' is not marked as parallel=true, running in parallel anyway due to -j${n}`);
    return n;
  }
  const h = hookConfig(host);
  const n = h.eventJobs.get(event) ?? h.jobs ?? 1;
  return n > 1 && !SERIAL.has(event) && all.every((x) => x.disabled || x.parallel) ? n : 1;
}
