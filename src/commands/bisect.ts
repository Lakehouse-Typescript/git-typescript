import { BisectRun } from "../bisect/run.js";
import { BisectSession, afterFindOption } from "../bisect/session.js";
import { BisectState } from "../bisect/state.js";
import { leave, type StepResult } from "../bisect/step.js";
import type { Invocation } from "../cli/command.js";
import { runGit } from "../cli/nested.js";
import { isCompletionRequest, Options } from "../cli/options.js";
import type { Context } from "../context.js";
import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { revisions } from "../revision/parse.js";
import { RevisionQuery } from "../revision/rev-list.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { readText } from "../util/fsutil.js";
import { shDequotePrefix } from "../util/quote.js";

const USAGE = [
  "git bisect start [--term-(bad|new)=<term-new> --term-(good|old)=<term-old>]\n                 [--no-checkout] [--first-parent] [--reset-when-found[=<where>]] [<bad> [<good>...]] [--] [<pathspec>...]",
  "git bisect (bad|new|<term-new>) [<rev>]",
  "git bisect (good|old|<term-old>) [<rev>...]",
  "git bisect terms [--term-(good|old) | --term-(bad|new)]",
  "git bisect skip [(<rev>|<range>)...]",
  "git bisect next",
  "git bisect reset [<commit>]",
  "git bisect (visualize|view)",
  "git bisect replay <logfile>",
  "git bisect log",
  "git bisect run [--reset-when-found[=<where>]] <cmd> [<arg>...]",
  "git bisect help",
];

/** Exit status of a program that ends with a negative code. */
const negative = (code: number): number => -code & 0xff;
const statusOf = (r: StepResult): number => (typeof r === "number" ? r : 0);

export async function bisect(c: Invocation): Promise<number> {
  const options = new Options(c.ctx, USAGE);
  if (isCompletionRequest(c.args)) {
    c.ctx.out("reset terms start next log replay skip visualize view run\n");
    return 0;
  }
  const [command, ...args] = options.parse(c.args, { stopAtNonOption: true });
  if (command === "help") throw options.usageError();
  return new BisectCommand(c.repo, options).run(command, args);
}

class BisectCommand {
  private readonly ctx: Context;
  private readonly state: BisectState;
  private readonly session: BisectSession;

  constructor(
    private readonly repo: Repository,
    private readonly options: Options,
  ) {
    this.ctx = repo.ctx;
    this.state = new BisectState(repo);
    this.session = new BisectSession(this.state, this.ctx.stdout);
  }

  async run(command: BStr | undefined, args: BStr[]): Promise<number> {
    switch (command) {
      case undefined: throw this.options.usageFatal("need a command");
      case "start": return statusOf(await this.session.start(args));
      case "reset": return this.reset(args);
      case "terms": return this.terms(args);
      case "next": return this.next(args);
      case "log": return this.log();
      case "replay": return this.replay(args);
      case "skip": return this.mark(command, this.expand(args));
      case "visualize": case "view": return this.view(args);
      case "run": return this.runTests(args);
      default:
        if (!this.isTerm(command)) throw this.options.usageFatal(`unknown command: '${command}'`);
        return this.mark(command, args);
    }
  }

  /** Whether a command is one of the two terms. The first one used settles which these are. */
  private isTerm(word: BStr): boolean {
    const { state } = this;
    if (!state.terms) {
      const pair = [["bad", "good"], ["new", "old"]].find((p) => p.includes(word));
      if (!pair) return false;
      state.terms = { bad: pair[0]!, good: pair[1]! };
      return state.saveTerms();
    }
    if (word === state.badTerm || word === state.goodTerm) return true;
    this.ctx.error(`Invalid command: you're currently in a ${state.badTerm}/${state.goodTerm} bisect`);
    return false;
  }

  /** Ranges in full. */
  private expand(args: readonly BStr[]): BStr[] {
    return args.flatMap((a) => (a.includes("..") ? Array.from(RevisionQuery.parse(this.repo, [a]).walk(), (c) => c.oid) : [a]));
  }

  private async mark(is: BStr, args: readonly BStr[]): Promise<number> {
    const { ctx, repo, state } = this;
    if (!(await this.session.ensureStarted())) return 1;
    if (is === state.badTerm && args.length > 1) {
      ctx.error(`'git bisect ${is}' can take only one argument.`);
      return 1;
    }
    const commits: Oid[] = [];
    for (const a of args.length ? args : [state.head ?? "HEAD"]) {
      const oid = revisions(repo).find(a)?.oid;
      if (!oid) {
        ctx.error(`Bad rev input: ${a}`);
        return 1;
      }
      const commit = revisions(repo).commitOf(oid);
      if (!commit) throw fatal(`Bad rev input (not a commit): ${a}`);
      commits.push(commit);
    }
    return statusOf(await this.session.test(is, commits));
  }

  private async next(args: readonly BStr[]): Promise<number> {
    if (args.length) {
      this.ctx.error("'git bisect next' requires 0 arguments");
      return 1;
    }
    return (await this.session.ensureStarted()) ? statusOf(await this.session.next()) : 1;
  }

  private async reset(args: readonly BStr[]): Promise<number> {
    if (args.length > 1) {
      this.ctx.error("'git bisect reset' requires either no argument or a commit");
      return 1;
    }
    const [to] = args;
    if (to !== undefined && !revisions(this.repo).find(to)) {
      this.ctx.error(`'${to}' is not a valid commit`);
      return 1;
    }
    return (await leave(this.state, to ?? this.state.start)) ? 0 : 1;
  }

  private terms(args: readonly BStr[]): number {
    const { ctx, state } = this;
    const { badTerm, goodTerm } = state;
    const [which] = args;
    if (args.length > 1) ctx.error("'git bisect terms' requires 0 or 1 argument");
    else if (!state.terms) ctx.error("no terms defined");
    else if (which === undefined) ctx.out(`Your current terms are '${goodTerm}' for the old state\nand '${badTerm}' for the new state.\n`);
    else if (which === "--term-good" || which === "--term-old") ctx.out(`${goodTerm}\n`);
    else if (which === "--term-bad" || which === "--term-new") ctx.out(`${badTerm}\n`);
    else {
      ctx.error(`invalid argument ${which} for 'git bisect terms'.\nSupported options are: --term-good|--term-old and --term-bad|--term-new.`);
      return 1;
    }
    return args.length > 1 || !state.terms ? 1 : 0;
  }

  private log(): number {
    const { log } = this.state;
    if (log === null) {
      this.ctx.error("We are not bisecting.");
      return 1;
    }
    this.ctx.out(log);
    return 0;
  }

  /** Do again what a log has. */
  private async replay(args: readonly BStr[]): Promise<number> {
    const { ctx, state, session, repo } = this;
    const [file] = args;
    if (file === undefined || args.length > 1) {
      ctx.error("no logfile given");
      return 1;
    }
    const text = readText(ctx.fs, file.startsWith("/") ? file : `${repo.top}/${file}`);
    if (!text) {
      ctx.error(`cannot read file '${file}' for replaying`);
      return 1;
    }
    state.clear();
    for (const line of text.split("\n")) {
      const m = /^[ \t]*git[- ]bisect[ \t]+([^ \t]*)[ \t]*([^]*)$/.exec(line.replace(/\r$/, ""));
      if (!m) continue;
      const word = m[1]!;
      const rest = m[2]!;
      if (word === "start") {
        if (statusOf(await session.start(shDequotePrefix(rest)))) return 1;
      } else if (word === "terms") {
        if (this.terms([rest])) return 1;
      } else if (!this.redo(word, rest)) return 1;
    }
    return (await session.ensureStarted()) ? statusOf(await session.goOn()) : 1;
  }
  private redo(is: BStr, rev: BStr): boolean {
    if (is !== "skip" && !this.isTerm(is)) {
      if (!this.state.terms) this.ctx.error(`'${is}'?? what are you talking about?`);
      return false;
    }
    const oid = revisions(this.repo).find(rev)?.oid;
    if (!oid) {
      this.ctx.error(`couldn't get the oid of the rev '${rev}'`);
      return false;
    }
    if (!this.state.mark(is, oid, rev)) return false;
    this.state.note(`git bisect ${is} ${rev}`);
    return true;
  }

  /** Show what is left with some command, `git log` or gitk by default. */
  private async view(args: readonly BStr[]): Promise<number> {
    const { ctx, state, repo } = this;
    if (state.bad === null || !state.good.length) return 1;
    const range = ["--bisect", "--"];
    if (!args.length && ["DISPLAY", "SESSIONNAME", "MSYSTEM", "SECURITYSESSIONID"].some((v) => ctx.env[v] !== undefined) && ctx.programPath("gitk") !== null) {
      return negative((await ctx.runForUser(["gitk", ...range], { cwd: repo.top })).status);
    }
    const command = args.length && !args[0]!.startsWith("-") ? args : ["log", ...args];
    return negative((await runGit(ctx, [...command, ...range], { cwd: repo.top, stdin: "inherit", stdout: "inherit" })).status);
  }

  private async runTests(args: BStr[]): Promise<number> {
    const { ctx, state } = this;
    if (!args.length) {
      ctx.error("'git bisect run' failed: no command provided.");
      return 1;
    }
    if (state.bad === null || !state.good.length) return 1;
    if (args[0] === "--reset-when-found" || args[0]!.startsWith("--reset-when-found=")) {
      const how = afterFindOption(ctx, args.shift()!);
      if (!how) return 1;
      if (state.head !== null) {
        ctx.error("options '--reset-when-found' and '--no-checkout' cannot be used together");
        return 1;
      }
      state.afterFind = how;
    }
    if (!args.length) {
      ctx.error("bisect run failed: no command provided.");
      return 1;
    }
    return new BisectRun(state, args).run();
  }
}
