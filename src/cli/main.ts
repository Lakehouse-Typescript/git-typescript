import type { Context } from "../context.js";
import { globalSources, loadSources } from "../setup.js";
import { badLine, Config } from "../config/config.js";
import type { FileSystem } from "../platform/types.js";
import type { BStr } from "../util/bytes.js";
import { fatal, strerror } from "../util/errors.js";
import { isProgram } from "../util/fsutil.js";
import { basename, isAbs } from "../util/paths.js";
import { shQuote, shQuotePretty } from "../util/quote.js";
import { GIT_VERSION, VERSION_LINE } from "../version.js";
import { COMMANDS } from "./registry.js";
import { execPath, HTML_PATH, INFO_PATH, install, MAN_PATH } from "./install.js";
import { aliasWords, commonHelp, DEPRECATED, findAlias, listCommands } from "./listing.js";
import { Paging } from "./pager.js";
import { reportFailure, runBuiltin, userConfig } from "./run.js";
import { unknownCommand } from "./unknown.js";

export function usageText(ctx: Context): string {
  return `usage: ${ctx.programName} [-v | --version] [-h | --help] [-C <path>] [-c <name>=<value>]
           [--exec-path[=<path>]] [--html-path] [--man-path] [--info-path]
           [-p | --paginate | -P | --no-pager] [--no-replace-objects] [--no-lazy-fetch]
           [--no-optional-locks] [--no-advice] [--bare] [--git-dir=<path>]
           [--work-tree=<path>] [--namespace=<name>] [--config-env=<name>=<envvar>]
           <command> [<args>]
`;
}

export { execPath, install };

interface Globals {
  pager: boolean | null;
}

/** Quote one `-c name=value` for GIT_CONFIG_PARAMETERS. */
export function addConfigParameter(ctx: Context, key: BStr, value: BStr | null): void {
  const item = value === null && key !== "" ? shQuote(key) : `${shQuote(key)}=${shQuote(value ?? "")}`;
  const had = ctx.env["GIT_CONFIG_PARAMETERS"];
  ctx.env["GIT_CONFIG_PARAMETERS"] = had ? `${had} ${item}` : item;
}

/** Why nobody can go to a directory, in the words of the system. */
function unreachable(fs: FileSystem, dir: BStr): string {
  try {
    fs.readdir(dir);
  } catch (e) {
    return strerror(e);
  }
  return strerror({ code: "EACCES" });
}

/** Splits "name=value" at the "=" that follows the variable name. */
export function splitAssignment(s: BStr): [BStr, BStr | null] {
  const eq = s.indexOf("=");
  if (eq < 0) return [s, null];
  return [s.slice(0, eq), s.slice(eq + 1)];
}

/** Options that ask for one fact and end the program. */
const QUERIES: Record<string, (ctx: Context) => BStr> = {
  "--exec-path": execPath,
  "--html-path": () => HTML_PATH,
  "--man-path": () => MAN_PATH,
  "--info-path": () => INFO_PATH,
};

class Stop extends Error {
  constructor(readonly status: number) {
    super();
  }
}

/** Handle options before the command name. Returns how many arguments were used. */
async function globalOptions(ctx: Context, args: BStr[], g: Globals): Promise<number> {
  const usage = (msg: string): Stop => {
    ctx.trace.command("_usage_");
    ctx.err(`${msg}\n${usageText(ctx)}`);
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
    if (Object.hasOwn(QUERIES, a)) {
      ctx.trace.command("_query_");
      ctx.out(QUERIES[a]!(ctx) + "\n");
      throw new Stop(0);
    } else if ((v = val("--exec-path")) !== null) {
      ctx.env["GIT_EXEC_PATH"] = v;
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
    } else if (a === "--shallow-file") {
      ctx.env["GIT_SHALLOW_FILE"] = next("no file given for '--shallow-file' option");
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
          throw fatal(`cannot change to '${dir}': ${unreachable(ctx.fs, abs)}`);
        }
        ctx.cwd = ctx.fs.realpath(abs);
        ctx.env["PWD"] = ctx.cwd;
      }
    } else if (a.startsWith("--list-cmds=")) {
      ctx.trace.command("_query_");
      ctx.out(listCommands(ctx, a.slice(12)));
      throw new Stop(0);
    } else {
      ctx.trace.command("_usage_");
      ctx.err(`unknown option: ${a}\n${usageText(ctx)}`);
      throw new Stop(129);
    }
  }
  return i;
}

/** Program `git-<name>` in the exec path or on PATH. */
export function findExternal(ctx: Context, name: BStr): BStr | null {
  if (name === "" || name.includes("/")) return null;
  const dirs = [execPath(ctx), ...(ctx.env["PATH"] ?? "/usr/bin:/bin").split(":")];
  for (const d of dirs) {
    if (d === "") continue;
    const p = `${isAbs(d) ? d : ctx.abs(d)}/git-${name}`;
    if (isProgram(ctx.fs, p)) return p;
  }
  return null;
}

/** Environment for programs that expect to find git's own tools. */
export function childEnv(ctx: Context): Record<string, BStr> {
  const x = execPath(ctx);
  if (!x) return { ...ctx.env };
  const path = ctx.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin";
  return { ...ctx.env, PATH: path.split(":")[0] === x ? path : `${x}:${path}` };
}

async function runExternal(ctx: Context, path: BStr, name: BStr, args: BStr[]): Promise<number> {
  const r = await ctx.runOpen([path, ...args], { env: childEnv(ctx), stdin: "inherit", stdout: "inherit", stderr: "inherit", argv0: `git-${name}`, traceAs: { cls: "dashed" } });
  if (r.error) throw fatal(`cannot exec 'git-${name}': ${strerror({ code: r.error })}`);
  return r.status;
}

/** The command an alias stands for runs like one of its own. */
async function runAliased(ctx: Context, args: BStr[]): Promise<number> {
  ctx.trace.command("_run_git_alias_");
  ctx.trace.argv("", "exec", ["git", ...args]);
  const { runGit } = await import("./nested.js");
  return (await runGit(ctx, args, { cls: "git_alias", stdin: "inherit", stdout: "inherit", stderr: "inherit" })).status;
}

async function dispatch(ctx: Context, name: BStr, args: BStr[], paging: Paging): Promise<number> {
  // Whatever a command starts can name git's own programs.
  ctx.env = childEnv(ctx);
  const done: BStr[] = [];
  let corrected = false;
  for (;;) {
    // `git foo --help` opens the manual page.
    if (args[0] === "--help" && (COMMANDS[name] || !done.length)) [name, args] = ["help", ["--exclude-guides", name, ...args.slice(1)]];
    // Only commands that are about to go may be replaced.
    if (!DEPRECATED.includes(name) || !findAlias(userConfig(ctx).config, name)) {
      if (COMMANDS[name]) {
        if (done.length) {
          paging.apply(() => userConfig(ctx).config);
          return runAliased(ctx, [name, ...args]);
        }
        ctx.trace.argv("", "built-in", ["git", name, ...args]);
        return runBuiltin(ctx, name, args, { paging });
      }
      const { config } = userConfig(ctx);
      paging.consult(config, name);
      paging.apply(() => config);
      ctx.trace.command("_run_dashed_");
      ctx.trace.argv("", "exec", [`git-${name}`, ...args]);
      const ext = findExternal(ctx, name);
      if (ext) return runExternal(ctx, ext, name, args);
      ctx.traceChild([`git-${name}`, ...args], { cls: "dashed" }).exit(-1, -1);
    }

    const { config, repo } = userConfig(ctx);
    const setting = findAlias(config, name);
    if (!setting) {
      if (done.length) {
        ctx.err(`expansion of alias '${done[0]}' failed; '${name}' is not a git command\n`);
        return 1;
      }
      const fixed = corrected ? 1 : unknownCommand(ctx, config, name);
      if (typeof fixed === "number") return fixed;
      name = fixed;
      corrected = true;
      continue;
    }
    if (done.includes(name)) {
      const shown = done.map((n, i) => `  ${n}${n === name ? " <==" : i === done.length - 1 ? " ==>" : ""}`);
      throw fatal(`alias loop detected: expansion of '${done[0]}' does not terminate:\n${shown.join("\n")}`);
    }
    if (setting.value === null) throw badLine(setting, `missing value for '${setting.key}'`);
    const alias = setting.value;
    if (args.length === 1 && args[0] === "-h") ctx.err(`'${name}' is aliased to '${alias}'\n`);
    if (alias[0] === "!") {
      const cmd = alias.slice(1);
      const top = repo?.workTree ?? null;
      ctx.trace.alias(name, [cmd]);
      ctx.trace.command("_run_shell_alias_");
      const env = childEnv(ctx);
      if (repo && top !== null) env["GIT_PREFIX"] = repo.prefix;
      const cwd = top !== null && repo?.layout.prefix !== null ? top : ctx.cwd;
      if (repo && cwd !== ctx.cwd && (repo.layout.explicit || env["GIT_WORK_TREE"])) {
        // Relative names no longer fit.
        env["GIT_DIR"] = repo.gitDir;
        if (env["GIT_WORK_TREE"]) env["GIT_WORK_TREE"] = cwd;
      }
      const r = await ctx.runOpen([cmd, ...args], { shell: true, env, cwd, stdin: "inherit", stdout: "inherit", stderr: "inherit", traceAs: { cls: "shell_alias" } });
      if (r.error) throw fatal(`while expanding alias '${name}': '${cmd}': ${strerror({ code: r.error })}`);
      return r.status;
    }
    done.push(name);
    const words = aliasWords(name, alias);
    const env = { ...ctx.env };
    const { cwd } = ctx;
    const own: Globals = { pager: null };
    const used = await globalOptions(ctx, words, own);
    const changed = Object.keys(ctx.env).find((k) => ctx.env[k] !== env[k] && !k.startsWith("GIT_CONFIG_PARAMETERS") && k !== "PWD");
    if (changed || own.pager === false || ctx.cwd !== cwd) throw fatal(`alias '${name}' changes environment variables.\nYou can use '!git' in the alias to do this`);
    paging.want = own.pager ?? paging.want;
    const rest = words.slice(used);
    if (rest.length === 0 && used > 0) throw fatal(`empty alias for ${name}`);
    if (rest.length === 0) {
      ctx.err(`expansion of alias '${name}' failed; '' is not a git command\n`);
      return 1;
    }
    if (rest[0] === name) throw fatal(`recursive alias: ${name}`);
    ctx.trace.alias(name, rest);
    ctx.trace.log("", `trace: alias expansion: ${name} => ${rest.map(shQuotePretty).join(" ")}`);
    args = [...rest.slice(1), ...args];
    name = rest[0]!;
  }
}

/** Run a whole command line. `argv[0]` is the program name. Returns the exit status. */
export async function main(ctx: Context, argv: readonly BStr[]): Promise<number> {
  let status = 0;
  const paging = new Paging(ctx);
  try {
    const early = earlyConfig(ctx);
    ctx.trace.settings = () => userConfig(ctx).config.entries;
    ctx.trace.begin(argv, GIT_VERSION, (key) => early.get(key));
    const args = argv.slice(1) as BStr[];
    const prog = basename(argv[0] ?? "git").replace(/\.(cjs|mjs|js|exe)$/, "");
    ctx.programName = prog === "git-ts" || prog === "git-typescript" ? prog : "git";
    if (prog.startsWith("git-") && prog !== ctx.programName) {
      const name = prog.slice(4);
      if (!COMMANDS[name]) throw fatal(`cannot handle ${name} as a builtin`);
      status = await runBuiltin(ctx, name, args);
    } else if (prog === "scalar") {
      status = await (await import("../commands/scalar.js")).scalar(ctx, args);
    } else {
      const g: Globals = { pager: null };
      const used = await globalOptions(ctx, args, g);
      paging.want = g.pager;
      const rest = args.slice(used);
      let name = rest.shift();
      if (name === undefined) {
        paging.apply(() => userConfig(ctx).config);
        ctx.out(usageText(ctx) + "\n" + commonHelp(ctx.programName));
        status = 1;
      } else {
        if (name === "--version" || name === "-v") name = "version";
        else if (name === "--help" || name === "-h") name = "help";
        status = await dispatch(ctx, name, rest, paging);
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
  await paging.end();
  ctx.runExitHandlers();
  ctx.release();
  ctx.trace.end(status);
  try {
    ctx.stderr.flush();
  } catch {
    // nowhere left to report to
  }
  return status;
}

/** Settings of the machine and the user, which everything depends on. */
function earlyConfig(ctx: Context): Config {
  const c = new Config();
  loadSources(ctx, c, globalSources(ctx), {});
  return c;
}

export { VERSION_LINE };
