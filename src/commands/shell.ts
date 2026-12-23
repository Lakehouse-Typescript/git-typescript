import type { Invocation } from "../cli/command.js";
import { runGit } from "../cli/nested.js";
import type { Context } from "../context.js";
import type { SpawnResult } from "../platform/types.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { isDirectory, isProgram } from "../util/fsutil.js";
import { shDequoteList, splitCommand } from "../util/quote.js";

/** Where the owner of an account puts what else may be run. */
const COMMANDS = "git-shell-commands";
const TOO_LONG = 4 << 20;

/** The login shell of accounts that may only fetch and push. */
export async function shell({ ctx, args }: Invocation): Promise<number> {
  if (args.length === 0) {
    const home = goHome(ctx);
    if (!isDirectory(home.fs, home.abs(COMMANDS))) {
      throw fatal(`Interactive git shell is not enabled.\nhint: ~/${COMMANDS} should exist and have read and execute access.`);
    }
    return converse(home);
  }
  if (args.length !== 2 || args[0] !== "-c") throw fatal("Run with no arguments or with -c cmd");
  const line = args[1]!;
  const service = /^git[- ](receive-pack|upload-pack|upload-archive)(?: ([^]*))?$/.exec(line);
  if (service) {
    const words = service[2]?.startsWith("'") ? shDequoteList(service[2]) : null;
    if (words?.length !== 1 || words[0]!.startsWith("-")) throw fatal("bad argument");
    const argv = [service[1]!, words[0]!];
    ctx.trace.argv("", "exec", ["git", ...argv]);
    return (await runGit(ctx, argv, { stdin: "inherit", stdout: "inherit", stderr: "inherit" })).status;
  }
  const home = goHome(ctx);
  const words = splitCommand(line);
  if (words === null) throw fatal(`invalid command format '${line}': ${unfinished(line)}`);
  const [name, ...rest] = words;
  if (!name || /^\s/.test(line) || !plain(name) || !isProgram(home.fs, home.abs(`${COMMANDS}/${name}`))) throw fatal(`unrecognized command '${line}'`);
  const r = runCommand(home, name, rest);
  if (r.signal !== null) ctx.platform.dieOf?.(r.signal);
  return r.status;
}

function goHome(ctx: Context): Context {
  const home = ctx.env["HOME"];
  if (home === undefined) throw fatal("could not determine user's home directory; HOME is unset");
  if (!isDirectory(ctx.fs, ctx.abs(home))) throw fatal("could not chdir to user's home directory");
  return ctx.derive({ cwd: ctx.abs(home) });
}

/** A name that stays in the directory. */
const plain = (name: BStr): boolean => !name.includes("/") && !name.startsWith(".");

const unfinished = (line: BStr): string => (line.endsWith("\\") ? "cmdline ends with \\" : "unclosed quote");

const runCommand = (ctx: Context, name: BStr, args: readonly BStr[]): SpawnResult => ctx.run([`${COMMANDS}/${name}`, ...args], { stdin: "inherit", stdout: "inherit", stderr: "inherit" });

function converse(ctx: Context): number {
  const has = (name: string): boolean => isProgram(ctx.fs, ctx.abs(`${COMMANDS}/${name}`));
  if (has("no-interactive-login")) return runCommand(ctx, "no-interactive-login", []).status;
  if (has("help")) runCommand(ctx, "help", []);
  for (;;) {
    ctx.err("git> ");
    const line = ctx.stdin.readLine(TOO_LONG);
    if (line === null) {
      ctx.err("\n");
      return 0;
    }
    if (line.length >= TOO_LONG) throw fatal("invalid command format: input too long");
    const words = splitCommand(line);
    if (words === null) {
      ctx.err(`invalid command format '${line}': ${unfinished(line)}\n`);
      continue;
    }
    const [name, ...rest] = words;
    if (!name || /^\s/.test(line)) continue;
    if (/^(quit|logout|exit|bye)$/.test(name)) return 0;
    if (!plain(name)) {
      ctx.err(`invalid command format '${name}'\n`);
      continue;
    }
    const r = runCommand(ctx, name, rest);
    if (r.error === "ENOENT") ctx.err(`unrecognized command '${name}'\n`);
    else if (r.error !== undefined) ctx.err(`fatal: cannot exec '${COMMANDS}/${name}': Permission denied\n`);
    else if (r.signal !== null) ctx.tellDeath(`${COMMANDS}/${name}`, r);
  }
}
