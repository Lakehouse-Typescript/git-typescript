import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import { eventDisabled, HOOK_EVENTS, listHooks, type HookHost } from "../hook-list.js";
import { runHooks } from "../hooks.js";
import { protectedConfig } from "../setup.js";
import type { BStr } from "../util/bytes.js";
import { fatal, strerror } from "../util/errors.js";
import { resolve } from "../util/paths.js";

const RUN = "git hook run [--allow-unknown-hook-name] [--ignore-missing] [--to-stdin=<path>] [(-j|--jobs) <n>]\n<hook-name> [-- <hook-args>]";
const LIST = "git hook list [--allow-unknown-hook-name] [-z] [--show-scope] <hook-name>";
const ANY_NAME = "allow running a hook with a non-native hook name";

export function hook(c: Invocation): number {
  const { ctx, maybeRepo: repo } = c;
  const host: HookHost = { ctx, repo, config: repo?.config ?? protectedConfig(ctx) };
  let status = 0;
  const p = new Options(ctx, [RUN, LIST]);
  let run: ((args: BStr[]) => number) | null = null;
  p.sub("run", () => (run = (a) => hookRun(host, a)));
  p.sub("list", () => (run = (a) => hookList(host, a)));
  const rest = p.parse(c.args);
  status = run!(rest);
  return status;
}

/** Catches typos: scripts for made-up events need an explicit option. */
function known(host: HookHost, event: BStr, any: boolean): boolean {
  if (any || HOOK_EVENTS.has(event)) return true;
  host.ctx.error(`unknown hook event '${event}';\nuse --allow-unknown-hook-name to allow non-native hook names`);
  return false;
}

function hookRun(host: HookHost, args: BStr[]): number {
  const { ctx } = host;
  let any = false;
  let missingOk = false;
  let input: BStr | null = null;
  let jobs: number | null = null;
  const p = new Options(ctx, [RUN]);
  p.bool("allow-unknown-hook-name", ANY_NAME, (v) => (any = v));
  p.bool("ignore-missing", "silently ignore missing requested <hook-name>", (v) => (missingOk = v));
  p.str("to-stdin", "path", "file to read into hooks' stdin", (v) => (input = v));
  p.int("j,jobs", "n", "run up to <n> hooks simultaneously (-1 for CPU count)", (v) => (jobs = v));
  const rest = p.parse(args, { keepDashDash: true });
  const event = rest[0];
  if (event === undefined || (rest.length > 1 && rest[1] !== "--" && rest[1] !== "--end-of-options")) throw p.usageError();
  if (jobs !== null && jobs < -1) throw fatal(`invalid value for -j: ${jobs} (use -1 for CPU count or a positive integer)`);
  if (!known(host, event, any)) return 1;
  const read = (path: BStr): Uint8Array => {
    try {
      // From where the hooks run, not from the user's directory.
      return ctx.fs.readFile(resolve(host.repo?.workTree ?? ctx.cwd, path));
    } catch (e) {
      throw fatal(`could not open '${path}' for reading: ${strerror(e)}`);
    }
  };
  const status = runHooks(host, event, rest.slice(2), { ...(input === null ? {} : { stdin: () => read(input!) }), jobs });
  if (status !== null || missingOk) return status ?? 0;
  ctx.error(`cannot find a hook named ${event}`);
  return 1;
}

function hookList(host: HookHost, args: BStr[]): number {
  const { ctx } = host;
  let any = false;
  let end = "\n";
  let scope = false;
  const p = new Options(ctx, [LIST]);
  p.flag("z", "use NUL as line terminator", () => (end = "\0"));
  p.bool("show-scope", "show the config scope that defined each hook", (v) => (scope = v));
  p.bool("allow-unknown-hook-name", ANY_NAME, (v) => (any = v));
  const [event, ...more] = p.parse(args);
  if (event === undefined || more.length) throw p.usageFatal("you must specify a hook event name to list");
  if (!known(host, event, any)) return 1;
  const hooks = listHooks(host, event);
  if (hooks.length === 0) {
    ctx.warning(`no hooks found for event '${event}'`);
    return 1;
  }
  const off = eventDisabled(host, event);
  for (const h of hooks) {
    const state = off ? "event-disabled\t" : h.disabled ? "disabled\t" : "";
    ctx.out(`${scope && h.name !== null ? h.scope + "\t" : ""}${state}${h.name ?? "hook from hookdir"}${end}`);
  }
  return 0;
}
