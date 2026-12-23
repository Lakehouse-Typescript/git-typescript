import type { Context } from "../context.js";
import { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { MemoryOutput } from "../util/io.js";
import { shQuote } from "../util/quote.js";
import { BisectSession } from "./session.js";
import { BisectState } from "./state.js";
import { BisectStep } from "./step.js";

/** Statuses that a shell gives a command it cannot start. */
const NOT_STARTED = [126, 127];
const SKIP = 125;

const isWrong = (code: number): boolean => code < 0 || code >= 128;

/** `git bisect run`: let a program do the tests. */
export class BisectRun {
  private readonly ctx: Context;
  private readonly command: BStr;

  constructor(
    private readonly state: BisectState,
    argv: readonly BStr[],
  ) {
    this.ctx = state.repo.ctx;
    this.command = argv.map(shQuote).join(" ");
  }

  async run(): Promise<number> {
    const { ctx, command } = this;
    for (let first = true; ; first = false) {
      const code = await this.tryIt();
      if (first && NOT_STARTED.includes(code) && !(await this.worksForGood(code))) return 1;
      if (isWrong(code)) {
        ctx.error(`bisect run failed: exit code ${code} from ${command} is < 0 or >= 128`);
        return -code & 0xff;
      }
      const status = await this.report(code);
      if (status !== null) return status;
    }
  }

  private async tryIt(): Promise<number> {
    this.ctx.out(`running ${this.command}\n`);
    return (await this.ctx.runForUser([this.command], { shell: true, cwd: this.state.repo.top })).status;
  }

  /** A command that cannot be started for the bad commit alone tells something; else it is itself at fault. */
  private async worksForGood(code: number): Promise<boolean> {
    const { state, ctx, command } = this;
    const step = new BisectStep(state, ctx.stdout);
    const now = state.current;
    if (!now || (await step.checkout(state.good[0]!)) !== "test") return false;
    const other = await this.tryIt();
    if (isWrong(other)) ctx.error(`unable to verify ${command} on '${state.goodTerm}' revision`);
    else if (other === code) ctx.error(`bogus exit code ${code} for '${state.goodTerm}' revision`);
    return (await step.checkout(now)) === "test" && !isWrong(other) && other !== code;
  }

  /** Go on with what a test said; the exit status when that is the end. */
  private async report(code: number): Promise<number | null> {
    const { ctx } = this;
    // The command may have changed anything.
    const state = new BisectState(Repository.discover(ctx));
    const said = new MemoryOutput();
    const session = new BisectSession(state, said);
    const { badTerm, goodTerm } = state;
    const is = code === SKIP ? "skip" : code === 0 ? goodTerm : badTerm;
    state.output = "";
    const { current } = state;
    const result = current && (await session.ensureStarted()) ? await session.test(is, [current]) : 1;
    ctx.out(said.text());
    ctx.stdout.flush();
    if (result !== "found" || state.start !== null) state.output = said.text();
    if (result === "test") return null;
    if (result === "found") {
      ctx.out(`bisect found first '${badTerm}' commit\n`);
      return 0;
    }
    if (result === 2) ctx.error("bisect run cannot continue any more");
    else ctx.error(`bisect run failed: 'git bisect ${is}' exited with error code ${-result}`);
    return result;
  }
}
