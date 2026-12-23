import type { Context } from "../context.js";
import { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { isCompletionRequest, isUsageRequest } from "./options.js";

/** One call of one command. */
export class Invocation {
  constructor(
    readonly ctx: Context,
    /** Command name as typed, e.g. "log". */
    readonly name: string,
    readonly args: BStr[],
    /** The repository around the current directory, when there is one. */
    readonly maybeRepo: Repository | null,
    private readonly startPaging: (fallback: boolean) => void = () => {},
  ) {}

  /** For commands with `ownPager`: send the output from here on through a pager, if the user's choice or `fallback` says so. */
  page(fallback = true): void {
    this.startPaging(fallback);
  }

  /** The repository; fails the way git does when there is none. */
  get repo(): Repository {
    if (this.maybeRepo) return this.maybeRepo;
    if (isUsageRequest(this.args) || isCompletionRequest(this.args)) return Repository.absent(this.ctx);
    throw fatal("not a git repository (or any of the parent directories): .git", "NOT_A_REPOSITORY");
  }
  /** Directory of the user below the work tree, with a trailing slash, or "". */
  get prefix(): BStr {
    return this.maybeRepo?.prefix ?? "";
  }
}

export type CommandFn = (c: Invocation) => number | void | Promise<number | void>;

export interface CommandSpec {
  load: () => Promise<Record<string, unknown>>;
  /** Exported function to call. */
  fn: string;
  /** need: a repository must exist. maybe: use one when it is there. none: do not look. */
  setup: "need" | "maybe" | "none";
  /** Fails without a work tree. */
  workTree?: boolean;
  /** Decides about paging by itself. */
  ownPager?: boolean;
  /** Counts as a program of its own rather than as a built-in. */
  program?: boolean;
  /** For our own scripts; not listed. */
  internal?: boolean;
}
