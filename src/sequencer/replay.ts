import { createCommit, keptHeaders } from "../commit/create.js";
import { MergeFailure } from "../merge/driver.js";
import { mergeOptions } from "../merge/options.js";
import { mergeSeries } from "../merge/ort.js";
import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { ExitError } from "../util/errors.js";
import { namedCommit, revertMessage } from "./message.js";

/** Applying commits somewhere else without touching the index or files. */

/** What to do with commits that have nothing to add any more. */
export type WhenEmpty = "drop" | "keep" | "abort";

export interface ReplayOptions {
  /** Undo the commits instead. */
  revert?: boolean;
  /** Put every commit on top of the one before, whatever its parent is, and leave merges out. */
  linear?: boolean;
  empty?: WhenEmpty;
  sign?: BStr | false;
}

export type ReplayOutcome = "done" | "conflict" | "merge" | "empty";

export class Replay {
  /** Where each commit went; for those that were left out, what stands in for them. */
  readonly made = new Map<Oid, Oid>();
  /** The commit made last. */
  tip: Oid;
  private readonly merge: ReturnType<typeof mergeSeries>;

  constructor(
    private readonly repo: Repository,
    private readonly onto: Oid,
    private readonly o: ReplayOptions = {},
  ) {
    this.tip = onto;
    this.merge = mergeSeries(repo, mergeOptions(repo, { base: "", ours: "", theirs: "" }, true));
  }

  private attempt<T>(oid: Oid, onto: Oid, merge: () => T): T {
    try {
      return merge();
    } catch (e) {
      if (!(e instanceof MergeFailure)) throw e;
      this.repo.ctx.error(`merge of ${oid} onto ${onto} failed`);
      throw new ExitError(128);
    }
  }

  /** Apply one commit. Its parents have to come before it. They can be others than the ones it was made with. */
  add(oid: Oid, parents: readonly Oid[] = this.repo.node(oid).parents): ReplayOutcome {
    const { repo, o } = this;
    const { tree } = repo.node(oid);
    if (parents.length > 1) {
      if (!o.linear) return "merge";
      this.made.set(oid, this.tip);
      return "done";
    }
    const parent = parents[0] ?? null;
    const on = o.linear || o.revert ? this.tip : ((parent === null ? undefined : this.made.get(parent)) ?? this.onto);
    const before = parent === null ? repo.algo.emptyTree : repo.node(parent).tree;
    const target = repo.node(on).tree;
    const [base, theirs] = o.revert ? [tree, before] : [before, tree];
    const merged = base === target ? { clean: true, tree: theirs } : this.attempt(oid, on, () => this.merge(base, target, theirs));
    if (!merged.clean) return "conflict";
    if (merged.tree === target && before !== tree && o.empty !== "keep") {
      if (o.empty === "abort") return "empty";
      this.made.set(oid, on);
      this.tip = on;
      return "done";
    }
    const old = repo.commit(oid);
    const own = namedCommit(repo, oid);
    this.tip = createCommit(repo, {
      tree: merged.tree,
      parents: [on],
      message: o.revert ? revertMessage(repo, own, null, false) : own.message,
      ...(o.revert ? {} : { author: old.author }),
      extra: keptHeaders(old),
      sign: o.sign ?? false,
    });
    this.made.set(oid, this.tip);
    return "done";
  }
}
