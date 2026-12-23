import type { Invocation } from "../cli/command.js";
import { runGit } from "../cli/nested.js";
import { Options } from "../cli/options.js";
import { userConfig } from "../cli/run.js";
import { DirDiff, parseRaw } from "../diff/dir-diff.js";
import type { EnvChange } from "../context.js";
import type { Repository } from "../repository.js";
import { Toolbox } from "../tools/toolbox.js";
import type { BStr } from "../util/bytes.js";
import { ExitError, fatal } from "../util/errors.js";

const HELPER = "git-difftool--helper";

const refuse = (one: string, two: string) => fatal(`options '${one}' and '${two}' cannot be used together`, "INVALID_ARGUMENT");

export async function difftool(c: Invocation): Promise<number> {
  const { ctx, maybeRepo: repo } = c;
  const config = repo?.config ?? userConfig(ctx).config;
  let gui: boolean | null = null;
  let tool: BStr | null = null;
  let command: BStr | null = null;
  let whole = false;
  let ask: boolean | null = null;
  let links = config.bool("core.symlinks", true);
  let help = false;
  let trust = config.bool("difftool.trustexitcode", false);
  let noIndex = false;
  const rest = new Options(ctx, ["git difftool [<options>] [<commit> [<commit>]] [--] [<path>...]"])
    .bool("g,gui", "use `diff.guitool` instead of `diff.tool`", (v) => (gui = v))
    .bool("d,dir-diff", "perform a full-directory diff", (v) => (whole = v))
    .flag("y,no-prompt", "do not prompt before launching a diff tool", () => (ask = false))
    .flag("prompt", "", () => (ask = true), { hidden: true })
    .bool("symlinks", "use symlinks in dir-diff mode", (v) => (links = v))
    .str("t,tool", "tool", "use the specified diff tool", (v) => (tool = v))
    .bool("tool-help", "print a list of diff tools that may be used with `--tool`", (v) => (help = v))
    .bool("trust-exit-code", "make 'git-difftool' exit when an invoked diff tool returns a non-zero exit code", (v) => (trust = v))
    .str("x,extcmd", "command", "specify a custom command for viewing diffs", (v) => (command = v))
    .bool("no-index", "passed to `diff`", (v) => (noIndex = v))
    .parse(c.args, { keepUnknown: true, keepDashDash: true });

  if (help) {
    ctx.out(new Toolbox(ctx, config, "diff", repo?.workTree ?? ctx.cwd).help());
    return 0;
  }
  if (!noIndex && !repo) throw fatal("difftool requires worktree or --no-index", "NOT_A_REPOSITORY");
  if (whole && noIndex) throw refuse("--dir-diff", "--no-index");
  if (gui && tool !== null) throw refuse("--gui", "--tool");
  if (gui && command !== null) throw refuse("--gui", "--extcmd");
  if (tool !== null && command !== null) throw refuse("--tool", "--extcmd");
  if (tool === "") throw fatal("no <tool> given for --tool=<tool>", "INVALID_ARGUMENT");
  if (command === "") throw fatal("no <cmd> given for --extcmd=<cmd>", "INVALID_ARGUMENT");

  const env: EnvChange = { GIT_DIFFTOOL_TRUST_EXIT_CODE: String(trust) };
  if (!noIndex) {
    env["GIT_WORK_TREE"] = repo!.requireWorkTree();
    env["GIT_DIR"] = repo!.gitDir;
  }
  if (gui !== null) env["GIT_MERGETOOL_GUI"] = String(gui);
  if (tool !== null) env["GIT_DIFF_TOOL"] = tool;
  if (command !== null) env["GIT_DIFFTOOL_EXTCMD"] = command;
  if (whole) return showDirectories(repo!, rest, links, command, env);
  if (ask !== null) env[ask ? "GIT_DIFFTOOL_PROMPT" : "GIT_DIFFTOOL_NO_PROMPT"] = "true";
  Object.assign(env, { GIT_PAGER: "", GIT_EXTERNAL_DIFF: HELPER });
  return (await runGit(ctx, ["diff", ...(noIndex ? ["--no-index"] : []), ...rest], { env, stdin: "inherit", stdout: "inherit" })).status;
}

async function showDirectories(repo: Repository, args: readonly BStr[], links: boolean, command: BStr | null, env: EnvChange): Promise<number> {
  const { ctx } = repo;
  const options = args.includes("--") ? args.slice(0, args.indexOf("--")) : args;
  if (options.includes("-c") || options.includes("--cc")) {
    throw fatal("combined diff formats ('-c' and '--cc') are not supported in\ndirectory diff mode ('-d' and '--dir-diff').", "INVALID_ARGUMENT");
  }
  const raw = await runGit(ctx, ["diff", "--raw", "--no-abbrev", "-z", ...args], { env });
  if (raw.status !== 0) {
    ctx.error("error occurred running diff --raw");
    return 1;
  }
  const { changes, odd } = parseRaw(raw.stdout);
  if (odd !== null) ctx.error(`expected ':', got '${odd}'`);
  if (!changes.length) return 0;

  const dirs = new DirDiff(repo, links);
  if (!changes.every((c) => dirs.add(c))) return 1;
  const sides = [`${dirs.left}/`, `${dirs.right}/`];
  const cwd = repo.requireWorkTree();
  let status: number;
  if (command !== null) {
    const r = await ctx.runForUser([command, ...sides], { cwd, env: { ...ctx.env, ...(env as Record<string, BStr>) } });
    if (r.error !== undefined) ctx.cannotRun(command, r.error);
    status = r.error === undefined ? r.status : -1;
  } else {
    status = (await runGit(ctx, ["difftool--helper", ...sides], { cwd, env: { ...env, GIT_DIFFTOOL_DIRDIFF: "true" }, stdin: "inherit", stdout: "inherit" })).status;
  }
  if (status !== 0) ctx.warning(`failed: ${status}`);
  if (!dirs.finish()) return 1;
  return status < 0 ? 1 : status;
}

/** Called for each file, with the arguments of an external diff program, or once with two directories. */
export async function difftoolHelper(c: Invocation): Promise<number> {
  const { ctx, args } = c;
  const { env } = ctx;
  const { config } = userConfig(ctx);
  const toolbox = new Toolbox(ctx, config, "diff", c.maybeRepo?.workTree ?? ctx.cwd);
  const trust = env["GIT_DIFFTOOL_TRUST_EXIT_CODE"] === "true";
  const command = env["GIT_DIFFTOOL_EXTCMD"] ?? "";
  const gui = env["GIT_MERGETOOL_GUI"];
  let tool = env["GIT_DIFF_TOOL"] ?? "";

  const launch = async (local: BStr, remote: BStr, merged: BStr): Promise<number> => {
    let status: number;
    if (command) {
      const vars = { LOCAL: local, REMOTE: remote, MERGED: merged, BASE: merged };
      status = (await ctx.runForUser(["/bin/sh", "-c", `${command} "$LOCAL" "$REMOTE"`, HELPER, ...args], { env: { ...env, ...vars } })).status;
    } else if (!toolbox.check(tool)) throw new ExitError(1);
    else status = await toolbox.run(tool, { base: merged, local, remote, merged, hasBase: false });
    // Beyond that it did not even start, or was killed.
    return trust || status >= 126 ? status : 0;
  };
  const choose = (): void => {
    if (!command && !tool) tool = toolbox.choose(gui === undefined ? null : gui === "true").name;
  };

  if (env["GIT_DIFFTOOL_DIRDIFF"]) {
    choose();
    return launch(args[0] ?? "", args[1] ?? "", "");
  }
  for (let i = 0; i + 7 <= args.length; i += 7) {
    choose();
    const [path, local, , , remote] = args.slice(i) as [BStr, BStr, BStr, BStr, BStr];
    if (wantsQuestion(toolbox, env)) {
      ctx.out(`\nViewing (${env["GIT_DIFF_PATH_COUNTER"] ?? ""}/${env["GIT_DIFF_PATH_TOTAL"] ?? ""}): '${path}'\nLaunch '${command || tool}' [Y/n]? `);
      ctx.stdout.flush();
      const answer = ctx.stdin.readLineAlone();
      if (answer === null) return 0;
      if (answer === "n") continue;
    }
    const status = await launch(local, remote, path);
    if (status !== 0) return status;
  }
  return 0;
}

function wantsQuestion(toolbox: Toolbox, env: Readonly<Record<string, BStr | undefined>>): boolean {
  const wanted = toolbox.flag("difftool.prompt") ?? toolbox.flag("mergetool.prompt") ?? true;
  return wanted ? !env["GIT_DIFFTOOL_NO_PROMPT"] : !!env["GIT_DIFFTOOL_PROMPT"];
}
