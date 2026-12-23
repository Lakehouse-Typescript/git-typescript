import type { Context } from "../context.js";
import { Repository } from "../repository.js";
import { protectedConfig } from "../setup.js";
import type { Config } from "../config/config.js";
import type { BStr } from "../util/bytes.js";
import { fatal, GitError, strerror } from "../util/errors.js";
import { basename, isAbs } from "../util/paths.js";
import { shQuote, splitCommand } from "../util/quote.js";
import { GIT_VERSION, VERSION_LINE } from "../version.js";
import { COMMANDS } from "./registry.js";
import { choosePager, startPager } from "./pager.js";
import { pagerConfig, pagerOverride, reportFailure, runBuiltin } from "./run.js";

const USAGE_TEXT = `usage: git [-v | --version] [-h | --help] [-C <path>] [-c <name>=<value>]
           [--exec-path[=<path>]] [--html-path] [--man-path] [--info-path]
           [-p | --paginate | -P | --no-pager] [--no-replace-objects] [--no-lazy-fetch]
           [--no-optional-locks] [--no-advice] [--bare] [--git-dir=<path>]
           [--work-tree=<path>] [--namespace=<name>] [--config-env=<name>=<envvar>]
           <command> [<args>]
`;
export { USAGE_TEXT };

/** Where the package keeps its own programs; set by the entry point. */
export const install = { execPath: "" as BStr };

export function execPath(ctx: Context): BStr {
  return ctx.env["GIT_EXEC_PATH"] || install.execPath;
}

interface Globals {
  pager: boolean | null;
}

/** Quote one `-c name=value` for GIT_CONFIG_PARAMETERS. */
export function addConfigParameter(ctx: Context, key: BStr, value: BStr | null): void {
  const item = value === null ? shQuote(key) : `${shQuote(key)}=${shQuote(value)}`;
  const had = ctx.env["GIT_CONFIG_PARAMETERS"];
  ctx.env["GIT_CONFIG_PARAMETERS"] = had ? `${had} ${item}` : item;
}

/** Splits "name=value" at the "=" that follows the variable name. */
export function splitAssignment(s: BStr): [BStr, BStr | null] {
  const eq = s.indexOf("=");
  if (eq < 0) return [s, null];
  return [s.slice(0, eq), s.slice(eq + 1)];
}

class Stop extends Error {
  constructor(readonly status: number) {
    super();
  }
}

/** Handle options before the command name. Returns how many arguments were used. */
async function globalOptions(ctx: Context, args: BStr[], g: Globals, inAlias = false): Promise<number> {
  const usage = (msg: string): Stop => {
    ctx.err(`${msg}\n${USAGE_TEXT}`);
    return new Stop(129);
  };
  const setDir = (name: string, v: BStr): void => {
    ctx.env[name] = v;
  };
  let i = 0;
  for (; i < args.length; i++) {
    const a = args[i]!;
    if (a[0] !== "-") break;
    if (a === "--help" || a === "-h" || a === "--version" || a === "-v") break;
    const next = (missing: string): BStr => {
      if (i + 1 >= args.length) throw usage(missing);
      return args[++i]!;
    };
    const val = (name: string): BStr | null => (a.startsWith(name + "=") ? a.slice(name.length + 1) : null);
    let v: BStr | null;
    if (a === "--exec-path") {
      ctx.out(execPath(ctx) + "\n");
      throw new Stop(0);
    } else if ((v = val("--exec-path")) !== null) {
      ctx.env["GIT_EXEC_PATH"] = v;
    } else if (a === "--html-path") {
      ctx.out(`${ctx.env["GIT_HTML_PATH"] ?? "/usr/share/doc/git-doc"}\n`);
      throw new Stop(0);
    } else if (a === "--man-path") {
      ctx.out(`${ctx.env["GIT_MAN_PATH"] ?? "/usr/share/man"}\n`);
      throw new Stop(0);
    } else if (a === "--info-path") {
      ctx.out("/usr/share/info\n");
      throw new Stop(0);
    } else if (a === "-p" || a === "--paginate") {
      g.pager = true;
    } else if (a === "-P" || a === "--no-pager") {
      g.pager = false;
    } else if (a === "--no-lazy-fetch") {
      ctx.env["GIT_NO_LAZY_FETCH"] = "1";
    } else if (a === "--no-replace-objects") {
      ctx.env["GIT_NO_REPLACE_OBJECTS"] = "1";
    } else if (a === "--no-optional-locks") {
      ctx.env["GIT_OPTIONAL_LOCKS"] = "0";
    } else if (a === "--no-advice") {
      ctx.env["GIT_ADVICE"] = "0";
    } else if (a === "--literal-pathspecs") {
      ctx.env["GIT_LITERAL_PATHSPECS"] = "1";
    } else if (a === "--no-literal-pathspecs") {
      ctx.env["GIT_LITERAL_PATHSPECS"] = "0";
    } else if (a === "--glob-pathspecs") {
      ctx.env["GIT_GLOB_PATHSPECS"] = "1";
    } else if (a === "--noglob-pathspecs") {
      ctx.env["GIT_NOGLOB_PATHSPECS"] = "1";
    } else if (a === "--icase-pathspecs") {
      ctx.env["GIT_ICASE_PATHSPECS"] = "1";
    } else if (a === "--git-dir" || (v = val("--git-dir")) !== null) {
      setDir("GIT_DIR", v ?? next("no directory given for '--git-dir' option"));
    } else if (a === "--namespace" || (v = val("--namespace")) !== null) {
      ctx.env["GIT_NAMESPACE"] = v ?? next("no namespace given for --namespace");
    } else if (a === "--work-tree" || (v = val("--work-tree")) !== null) {
      setDir("GIT_WORK_TREE", v ?? next("no directory given for '--work-tree' option"));
    } else if (a === "--attr-source" || (v = val("--attr-source")) !== null) {
      ctx.env["GIT_ATTR_SOURCE"] = v ?? next("no attribute source given for --attr-source");
    } else if (a === "--bare") {
      ctx.env["GIT_IMPLICIT_WORK_TREE"] = "0";
      ctx.env["GIT_DIR"] ??= ctx.cwd;
    } else if (a === "-c") {
      const [k, value] = splitAssignment(next("-c expects a configuration string"));
      addConfigParameter(ctx, k, value);
    } else if (a === "--config-env" || (v = val("--config-env")) !== null) {
      const spec = v ?? next("no config key given for --config-env");
      const eq = spec.lastIndexOf("=");
      if (eq < 0) throw fatal(`invalid config format: ${spec}`);
      const [key, name] = [spec.slice(0, eq), spec.slice(eq + 1)];
      if (name === "") throw fatal(`missing environment variable name for configuration '${key}'`);
      const value = ctx.env[name];
      if (value === undefined) throw fatal(`missing environment variable '${name}' for configuration '${key}'`);
      addConfigParameter(ctx, key, value);
    } else if (a === "-C") {
      const dir = next("no directory given for '-C' option");
      if (dir !== "") {
        const abs = ctx.abs(dir);
        const st = ctx.fs.stat(abs);
        if (!st || (st.mode & 0o170000) !== 0o040000 || !ctx.fs.access(abs, 1)) {
          throw fatal(`cannot change to '${dir}': ${strerror({ code: !st ? "ENOENT" : (st.mode & 0o170000) !== 0o040000 ? "ENOTDIR" : "EACCES" })}`);
        }
        ctx.cwd = ctx.fs.realpath(abs);
        ctx.env["PWD"] = ctx.cwd;
      }
    } else if (a.startsWith("--list-cmds=")) {
      const { listCommands } = await import("../commands/help.js");
      ctx.out(listCommands(ctx, a.slice(12)));
      throw new Stop(0);
    } else {
      if (inAlias) break;
      ctx.err(`unknown option: ${a}\n${USAGE_TEXT}`);
      throw new Stop(129);
    }
  }
  return i;
}

function configFor(ctx: Context): { config: Config; repo: Repository | null } {
  let repo: Repository | null = null;
  try {
    repo = Repository.discover(ctx, { gently: true, ignoreFormat: true });
  } catch (e) {
    if (!(e instanceof GitError)) throw e;
  }
  return { config: repo?.config ?? protectedConfig(ctx), repo };
}

/** alias.<name> or, for names with other characters, alias.<name>.command. */
function findAlias(config: Config, name: BStr): BStr | null | undefined {
  const plain = /^[A-Za-z][A-Za-z0-9-]*$/.test(name) ? config.entry(`alias.${name.toLowerCase()}`) : null;
  const e = config.entry(`alias.${name}.command`) ?? plain;
  return e ? e.value : undefined;
}

/** Program `git-<name>` in the exec path or on PATH. */
export function findExternal(ctx: Context, name: BStr): BStr | null {
  if (name === "" || name.includes("/")) return null;
  const dirs = [execPath(ctx), ...(ctx.env["PATH"] ?? "/usr/bin:/bin").split(":")];
  for (const d of dirs) {
    if (d === "") continue;
    const p = `${isAbs(d) ? d : ctx.abs(d)}/git-${name}`;
    const st = ctx.fs.stat(p);
    if (st && (st.mode & 0o170000) === 0o100000 && ctx.fs.access(p, 1)) return p;
  }
  return null;
}

/** Environment for programs that expect to find git's own tools. */
export function childEnv(ctx: Context): Record<string, BStr> {
  const x = execPath(ctx);
  if (!x) return ctx.env;
  const path = ctx.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin";
  return { ...ctx.env, PATH: path.split(":")[0] === x ? path : `${x}:${path}` };
}

async function runExternal(ctx: Context, path: BStr, name: BStr, args: BStr[], g: Globals): Promise<number> {
  let pager = null;
  const plain = ctx.stdout;
  let want = g.pager;
  if (want === null) {
    const { repo } = configFor(ctx);
    want = pagerConfig(ctx, repo, name);
  }
  if (want) {
    const cmd = choosePager(ctx, configFor(ctx).config, pagerOverride.get(ctx) ?? null);
    if (cmd !== null) pager = startPager(ctx, cmd);
  }
  ctx.trace.argv("", "exec", [`git-${name}`, ...args]);
  const r = ctx.run([path, ...args], { env: childEnv(ctx), stdin: "inherit", stdout: "inherit", stderr: "inherit", argv0: `git-${name}`, traceAs: { cls: "dashed" } });
  if (pager) {
    await pager.finish();
    ctx.stdout = plain;
  }
  if (r.error) throw fatal(`cannot exec 'git-${name}': ${strerror({ code: r.error })}`);
  return r.status;
}

async function dispatch(ctx: Context, name: BStr, args: BStr[], g: Globals): Promise<number> {
  const done: BStr[] = [];
  let tried = false;
  for (;;) {
    if (COMMANDS[name]) {
      ctx.trace.argv("", "built-in", ["git", name, ...args]);
      // `git foo --help` opens the manual page.
      if (args[0] === "--help" && args.length >= 1) return runBuiltin(ctx, "help", args[1]?.startsWith("-") ? [args[1]!, name] : [name], { pager: g.pager });
      return runBuiltin(ctx, name, args, { pager: g.pager });
    }
    const ext = findExternal(ctx, name);
    if (ext) return runExternal(ctx, ext, name, args, g);

    const { config, repo } = configFor(ctx);
    const alias = findAlias(config, name);
    if (alias === undefined) {
      const { unknownCommand } = await import("../commands/help.js");
      const fixed = tried ? null : unknownCommand(ctx, config, name);
      if (typeof fixed === "string") {
        name = fixed;
        tried = true;
        continue;
      }
      return fixed ?? 1;
    }
    if (alias === null) throw new GitError("CONFIG_INVALID", `missing value for 'alias.${name}'`);
    if (alias[0] === "!") {
      const cmd = alias.slice(1);
      const top = repo?.workTree ?? null;
      const env = childEnv(ctx);
      if (repo && top !== null) env["GIT_PREFIX"] = repo.prefix;
      if (repo?.layout.explicit) env["GIT_DIR"] = repo.gitDir;
      ctx.trace.alias(name, [cmd]);
      ctx.trace.command("_run_shell_alias_");
      const r = ctx.run([cmd, ...args], { shell: true, env, cwd: top !== null && repo?.layout.prefix !== null ? top : ctx.cwd, stdin: "inherit", stdout: "inherit", stderr: "inherit", traceAs: { cls: "shell_alias" } });
      if (r.error) throw fatal(`while expanding alias '${name}': '${cmd}': ${strerror({ code: r.error })}`);
      return r.status;
    }
    if (done.includes(name)) {
      const shown = done.map((n, i) => `  ${n}${n === name ? " <==" : i === done.length - 1 ? " ==>" : ""}`);
      throw fatal(`alias loop detected: expansion of '${done[0]}' does not terminate:\n${shown.join("\n")}`);
    }
    done.push(name);
    const words = splitCommand(alias);
    if (words === null) throw fatal(`bad alias.${name} string: ${/\\$/.test(alias) ? "cmdline ends with \\" : "unclosed quote"}`);
    const env = { ...ctx.env };
    const used = await globalOptions(ctx, words, g, true);
    const changed = Object.keys(ctx.env).find((k) => ctx.env[k] !== env[k] && !k.startsWith("GIT_CONFIG_PARAMETERS") && k !== "PWD");
    if (changed) throw fatal(`alias '${name}' changes environment variables.\nYou can use '!git' in the alias to do this`);
    const rest = words.slice(used);
    if (rest.length === 0) {
      ctx.err(`expansion of alias '${name}' failed; '' is not a git command\n`);
      return 1;
    }
    if (rest[0] === name) throw fatal(`recursive alias: ${name}`);
    ctx.trace.alias(name, rest);
    ctx.trace.command("_run_git_alias_");
    ctx.trace.argv("", "alias expansion: " + name + " =>", rest);
    args = [...rest.slice(1), ...args];
    name = rest[0]!;
  }
}

/** Run a whole command line. `argv[0]` is the program name. Returns the exit status. */
export async function main(ctx: Context, argv: readonly BStr[]): Promise<number> {
  let status = 0;
  try {
    ctx.trace.begin(argv, GIT_VERSION, lazyTraceConfig(ctx));
    const args = argv.slice(1) as BStr[];
    const prog = basename(argv[0] ?? "git").replace(/\.(cjs|mjs|js|exe)$/, "");
    if (prog.startsWith("git-") && prog !== "git-ts") {
      const name = prog.slice(4);
      if (!COMMANDS[name]) throw fatal(`cannot handle ${name} as a builtin`);
      status = await runBuiltin(ctx, name, args, { pager: null });
    } else {
      const g: Globals = { pager: null };
      const used = await globalOptions(ctx, args, g);
      const rest = args.slice(used);
      let name = rest.shift();
      if (name === undefined) {
        const { commonHelp } = await import("../commands/help.js");
        ctx.out(USAGE_TEXT + "\n" + commonHelp());
        status = 1;
      } else {
        if (name === "--version" || name === "-v") name = "version";
        else if (name === "--help" || name === "-h") name = "help";
        status = await dispatch(ctx, name, rest, g);
      }
    }
    ctx.stdout.flush();
  } catch (e) {
    status = e instanceof Stop ? e.status : reportFailure(ctx, e);
    try {
      ctx.stdout.flush();
    } catch (f) {
      const s = reportFailure(ctx, f);
      if (status === 0) status = s;
    }
  }
  ctx.runExitHandlers();
  ctx.trace.end(status);
  try {
    ctx.stderr.flush();
  } catch {
    // nowhere left to report to
  }
  return status;
}

function lazyTraceConfig(ctx: Context): (key: string) => BStr | null {
  let c: Config | null = null;
  return (key) => {
    if (!c) {
      try {
        c = protectedConfig(ctx);
      } catch {
        return null;
      }
    }
    return c.get(key);
  };
}

export { VERSION_LINE };
