import type { Context } from "../context.js";
import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { runGit } from "../cli/nested.js";
import { revisions } from "../revision/parse.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import type { Output } from "../util/io.js";
import { shQuote } from "../util/quote.js";
import { askTerminal } from "../util/terminal.js";
import type { AfterFind, BisectState } from "./state.js";
import { BisectStep, type StepResult } from "./step.js";

const quoteAll = (words: readonly BStr[]): BStr => words.map((w) => ` ${shQuote(w)}`).join("");

/** The value of --reset-when-found; null, with a message, when it is none. */
export function afterFindOption(ctx: Context, option: BStr): AfterFind | null {
  const at = option.indexOf("=");
  const how = at < 0 ? "original" : option.slice(at + 1);
  if (how === "original" || how === "found") return how;
  ctx.error(`invalid value for '--reset-when-found': '${how}'`);
  return null;
}

/** The things that move a bisection on. What they have to say goes to `out`. */
export class BisectSession {
  constructor(
    private readonly state: BisectState,
    private readonly out: Output,
  ) {}

  private get repo(): Repository {
    return this.state.repo;
  }
  private get ctx(): Context {
    return this.state.repo.ctx;
  }

  /** Begin a new one: `[<options>] [<bad> [<good>...]] [--] [<paths>...]`. */
  async start(args: readonly BStr[]): Promise<StepResult> {
    const { state, ctx, repo } = this;
    let bad = "bad";
    let good = "good";
    let named = false;
    let noCheckout = repo.bare;
    let firstParent = false;
    let afterFind: AfterFind | null = null;
    const revs: Oid[] = [];
    const strict = args.includes("--");
    let i = 0;
    for (; i < args.length; i++) {
      const a = args[i]!;
      const term = /^--term-(good|old|bad|new)(?:=([^]*))?$/.exec(a);
      if (a === "--") break;
      else if (a === "--no-checkout") noCheckout = true;
      else if (a === "--first-parent") firstParent = true;
      else if (a === "--reset-when-found" || a.startsWith("--reset-when-found=")) {
        afterFind = afterFindOption(ctx, a);
        if (!afterFind) return 1;
      } else if (term) {
        const word = term[2] ?? args[++i];
        if (word === undefined) {
          ctx.error("'' is not a valid term");
          return 1;
        }
        named = true;
        if (term[1] === "good" || term[1] === "old") good = word;
        else bad = word;
      } else if (a.startsWith("--")) {
        ctx.error(`unrecognized option: '${a}'`);
        return 1;
      } else {
        const oid = revisions(repo).find(`${a}^{commit}`)?.oid;
        if (oid) revs.push(oid);
        else if (strict) throw fatal(`'${a}' does not appear to be a valid revision`);
        else break;
      }
    }
    if (afterFind && noCheckout) {
      ctx.error("options '--reset-when-found' and '--no-checkout' cannot be used together");
      return 1;
    }
    const from = await this.origin(noCheckout);
    if (!from) return 1;

    state.clear();
    state.start = from.name;
    if (noCheckout) state.head = from.oid;
    state.firstParent = firstParent;
    state.afterFind = afterFind;
    // One path without "--" before it has never counted.
    state.names = args.length - i > 1 ? quoteAll(args.slice(i)) : "";
    state.terms = { bad, good };
    if (!revs.every((oid, n) => state.mark(n ? good : bad, oid))) return 1;
    if (!named && !revs.length) state.terms = null;
    else if (!state.saveTerms()) return 1;
    state.note(`git bisect start${quoteAll(args)}`);
    const result = await this.goOn();
    if (typeof result === "number" && result) state.clear();
    return result;
  }

  /** Where to return to at the end. A bisection that is under way goes back to its own beginning first. */
  private async origin(noCheckout: boolean): Promise<{ name: BStr; oid: Oid } | null> {
    const { state, ctx, repo } = this;
    const name = state.start;
    const head = repo.refs.resolve("HEAD");
    if (name !== null) {
      if (!noCheckout) {
        const { status } = await runGit(ctx, ["checkout", name, "--"], { cwd: repo.top, stdout: "inherit" });
        if (status) {
          ctx.error(`checking out '${name}' failed. Try 'git bisect start <valid-branch>'.`);
          return null;
        }
      }
      const oid = revisions(repo).find(name)?.oid;
      if (oid) return { name, oid };
    }
    if (!head) {
      ctx.error("bad HEAD - I need a HEAD");
      return null;
    }
    const { oid } = head;
    if (oid !== null && head.name === "HEAD") return { name: oid, oid };
    if (oid !== null && head.name.startsWith("refs/heads/")) return { name: head.name.slice(11), oid };
    ctx.error("bad HEAD - strange symbolic ref");
    return null;
  }

  /** Take in what the tests of some commits said. */
  async test(is: BStr, commits: readonly Oid[]): Promise<StepResult> {
    const { state } = this;
    for (const oid of commits) {
      if (!state.mark(is, oid)) return 1;
      state.note(`git bisect ${is} ${oid}`);
      const { expected } = state;
      if (expected !== null && expected !== oid) state.forgetExpected();
    }
    return this.goOn();
  }

  /** Choose what is next, or say what is missing for that. */
  async goOn(): Promise<StepResult> {
    const { state } = this;
    const { good, bad, goodTerm, badTerm } = state;
    if (good.length && bad !== null) return this.step();
    let text = `status: waiting for both '${goodTerm}' and '${badTerm}' commits`;
    if (good.length) text = `status: waiting for '${badTerm}' commit, ${good.length} '${goodTerm}' commit${good.length > 1 ? "s" : ""} known`;
    else if (bad !== null) text = `status: waiting for '${goodTerm}' commit(s), '${badTerm}' commit known`;
    state.note(`# ${text}`);
    this.out.write(`${text}\n`);
    return 0;
  }

  /** `git bisect next`: a bad commit will do. */
  async next(): Promise<StepResult> {
    const { state, ctx } = this;
    if (state.bad === null) {
      ctx.error('You need to give me at least one bad|new and good|old revision.\nYou can use "git bisect bad|new" and "git bisect good|old" for that.');
      return 1;
    }
    if (!state.good.length) {
      ctx.warning(`bisecting only with a ${state.badTerm} commit`);
      if (ctx.stdin.isTTY && !agreed(ctx, "Are you sure [Y/n]? ")) return 1;
    }
    return this.step();
  }

  step(): Promise<StepResult> {
    return new BisectStep(this.state, this.out).run();
  }

  /** A bisection has to be under way; on a terminal one can be started for this. */
  async ensureStarted(): Promise<boolean> {
    const { state, ctx } = this;
    if (state.start !== null) return true;
    ctx.err('You need to start by "git bisect start"\n\n');
    if (!ctx.stdin.isTTY || !agreed(ctx, "Do you want me to do it for you [Y/n]? ")) return false;
    const { terms } = state;
    const started = !(await this.start([]));
    state.terms = terms;
    if (terms) state.saveTerms();
    return started;
  }
}

function agreed(ctx: Context, question: string): boolean {
  return !/^n/i.test(askTerminal(ctx, question, true));
}
