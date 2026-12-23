import { runGit } from "../cli/nested.js";
import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { Bisection, bisectSteps } from "../revision/bisect.js";
import { isAncestor, mergeBasesMany } from "../revision/graph.js";
import { RevisionQuery } from "../revision/rev-list.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import type { Output } from "../util/io.js";
import { shDequoteList } from "../util/quote.js";
import { BisectState } from "./state.js";

/** How a step ended: a commit waits to be tested, the search is over, or an exit status. */
export type StepResult = "test" | "found" | number;

const plural = (n: number, one: string): string => `${n} ${one}${n === 1 ? "" : "s"}`;

/** Finds what to test next and checks it out. */
export class BisectStep {
  private readonly bad: Oid;
  private readonly good: Oid[];
  private readonly skipped: Set<Oid>;

  constructor(
    private readonly state: BisectState,
    private readonly out: Output,
  ) {
    this.bad = state.bad!;
    this.good = state.good;
    this.skipped = new Set(state.skipped);
  }

  private get repo(): Repository {
    return this.state.repo;
  }
  private say(text: BStr): void {
    this.out.write(text);
  }

  async run(): Promise<StepResult> {
    const { state, bad, good } = this;
    const quoted = state.names;
    if (quoted === null) throw fatal(`could not open '${this.repo.show(this.repo.gitPath("BISECT_NAMES"))}' for reading: No such file or directory`);
    const names = shDequoteList(quoted);
    if (!names) throw fatal(`Badly quoted content in file '${this.repo.show(this.repo.gitPath("BISECT_NAMES"))}': ${quoted.trimEnd()}`);

    const base = await this.checkBases();
    if (base !== null) return base;

    const left = Bisection.of(RevisionQuery.parse(this.repo, [...this.range(), ...(state.firstParent ? ["--first-parent"] : []), "--", ...names.filter((n) => n !== "--")]));
    const { pick, best, skipped } = left.bestExcept(this.skipped);
    if (!pick || !left.all) {
      if (skipped.length) return this.onlySkipped(skipped);
      if (good.some((g) => isAncestor(this.repo, bad, g))) {
        this.say(`${bad} was both '${state.goodTerm}' and '${state.badTerm}'\n`);
        return 1;
      }
      this.repo.ctx.err("No testable commit found.\nMaybe you started with bad path arguments?\n");
      return 4;
    }
    if (pick.oid === bad) return skipped.length ? this.onlySkipped([...skipped, bad]) : this.found();
    this.say(`Bisecting: ${plural(left.all - best!.reaches - 1, "revision")} left to test after this (roughly ${plural(bisectSteps(left.all), "step")})\n`);
    return this.checkout(pick.oid);
  }

  private range(): BStr[] {
    return [this.bad, ...this.good.map((g) => `^${g}`)];
  }

  /**
   * Good commits that are not ancestors of the bad one tell nothing about
   * those of the merge bases, so these are tested first.
   */
  private async checkBases(): Promise<StepResult | null> {
    const { state, bad, good } = this;
    if (state.basesDone || !good.length) return null;
    if (!good.every((g) => isAncestor(this.repo, g, bad))) {
      for (const base of mergeBasesMany(this.repo, bad, good)) {
        if (base === bad) return this.badBase();
        if (good.includes(base)) continue;
        if (this.skipped.has(base)) {
          this.repo.ctx.warning(`the merge base between ${bad} and [${good.join(" ")}] must be skipped.\nSo we cannot be sure the first '${state.badTerm}' commit is between ${base} and ${bad}.\nWe continue anyway.`);
          continue;
        }
        this.say("Bisecting: a merge base must be tested\n");
        return this.checkout(base);
      }
    }
    state.basesDone = true;
    return null;
  }

  private badBase(): number {
    const { bad, good, state } = this;
    const { ctx } = this.repo;
    const { badTerm, goodTerm } = state;
    if (state.expected !== bad) {
      ctx.err(`Some '${goodTerm}' revs are not ancestors of the '${badTerm}' rev.\ngit bisect cannot work properly in this case.\nMaybe you mistook '${goodTerm}' and '${badTerm}' revs?\n`);
      return 1;
    }
    const between = `between ${bad} and [${good.join(" ")}].\n`;
    if (badTerm === "bad" && goodTerm === "good") ctx.err(`The merge base ${bad} is bad.\nThis means the bug has been fixed ${between}`);
    else if (badTerm === "new" && goodTerm === "old") ctx.err(`The merge base ${bad} is new.\nThe property has changed ${between}`);
    else ctx.err(`The merge base ${bad} is '${badTerm}'.\nThis means the first '${goodTerm}' commit is ${between}`);
    return 3;
  }

  /** Make a commit the one to test. */
  async checkout(oid: Oid): Promise<StepResult> {
    const { state } = this;
    state.expected = oid;
    if (state.head !== null) state.head = oid;
    else {
      this.out.flush();
      const { status } = await runGit(this.repo.ctx, ["checkout", "-q", oid, "--"], { cwd: this.repo.top, stdout: this.out });
      if (status) return status;
    }
    this.say(`[${oid}] ${state.subject(oid)}\n`);
    return "test";
  }

  private onlySkipped(which: readonly Oid[]): number {
    const { state } = this;
    this.say(`There are only 'skip'ped commits left to test.\nThe first '${state.badTerm}' commit could be any of:\n${which.map((o) => `${o}\n`).join("")}We cannot bisect more!\n`);
    state.note("# only skipped commits left to test");
    for (const c of RevisionQuery.parse(this.repo, this.range()).walk()) state.noteCommit(`possible first '${state.badTerm}' commit`, c.oid);
    return 2;
  }

  private async found(): Promise<StepResult> {
    const { state, bad } = this;
    this.say(`${bad} is the first '${state.badTerm}' commit\n`);
    this.out.flush();
    const { status } = await runGit(this.repo.ctx, ["--no-pager", "show", "--stat", "--summary", "--no-abbrev-commit", "--diff-merges=first-parent", bad], { cwd: this.repo.top, stdout: this.out });
    if (status) throw fatal(`unable to start 'show' for object '${bad}'`);
    state.noteCommit(`first '${state.badTerm}' commit`, bad);
    if (state.afterFind && !(await leave(state, state.afterFind === "found" ? `refs/bisect/${state.badTerm}` : state.start, true))) return 1;
    return "found";
  }
}

/** Go somewhere and forget the bisection; false, and still in the middle of it, when that fails. */
export async function leave(state: BisectState, where: BStr | null, quiet = false): Promise<boolean> {
  const { ctx, top } = state.repo;
  if (where !== null && state.head === null) {
    const { status } = await runGit(ctx, ["checkout", "--ignore-other-worktrees", ...(quiet ? ["--quiet"] : []), where, "--"], { cwd: top, stdout: "inherit" });
    if (status) {
      ctx.error(`could not check out original HEAD '${where}'. Try 'git bisect reset <commit>'.`);
      return false;
    }
  }
  state.clear();
  return true;
}
