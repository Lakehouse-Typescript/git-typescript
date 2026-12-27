import type { Paths } from "./args.js";
import type { Stoppable } from "./git.js";
import type { Person } from "./types.js";

/** Leaves out what is undefined, so that it changes nothing. */
export function given<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}

export interface StatusOptions {
  /** "normal" lists a directory without tracked files as one entry that ends in "/", and "all" lists the files in it. */
  untracked?: "no" | "normal" | "all" | undefined;
  ignored?: boolean | undefined;
  paths?: Paths | undefined;
}
export interface LogOptions extends Stoppable {
  /** Revisions and ranges: "main", "v1.0..HEAD", ["main", "^release"]. Omit for HEAD. An empty list is invalid. */
  revisions?: string | readonly string[] | undefined;
  /** Only commits that change these. */
  paths?: Paths | undefined;
  /** Maximum commits to return. Zero returns an empty page. */
  maxCount?: number | undefined;
  /** Keep the oldest matching commits. Use this in place of maxCount and skip. */
  maxCountOldest?: number | undefined;
  /** Number of commits to skip before applying maxCount. */
  skip?: number | undefined;
  since?: Date | string | undefined;
  until?: Date | string | undefined;
  /** Pattern that the name or address of the author has to match. */
  author?: string | undefined;
  /** Pattern the message has to match. */
  grep?: string | undefined;
  firstParent?: boolean | undefined;
  noMerges?: boolean | undefined;
  /** Every ref instead of just the given revisions. */
  all?: boolean | undefined;
  /** Follow one file across renames. */
  follow?: boolean | undefined;
  order?: "date" | "topo" | "author-date" | undefined;
  reverse?: boolean | undefined;
}
export interface DiffRequest {
  /** Compare this revision, HEAD unless something else is said... */
  from?: string | undefined;
  /** ...with this one. Without it, with the files, or the index when `staged`. */
  to?: string | undefined;
  /** HEAD (or `from`) against the index. */
  staged?: boolean | undefined;
  paths?: Paths | undefined;
  context?: number | undefined;
  /** Detect renames; on by default. */
  renames?: boolean | undefined;
  copies?: boolean | undefined;
  algorithm?: "myers" | "minimal" | "patience" | "histogram" | undefined;
  ignoreWhitespace?: "all" | "change" | "at-eol" | undefined;
}
export interface CommitOptions extends Stoppable {
  /** Needed, unless `amend` keeps the old one or a merge has prepared one. */
  message?: string | undefined;
  author?: (Person & { date?: Date | undefined }) | undefined;
  /** Commit time; defaults to now. */
  date?: Date | undefined;
  /** Replace the last commit. */
  amend?: boolean | undefined;
  /** Stage changes of tracked files first. */
  all?: boolean | undefined;
  allowEmpty?: boolean | undefined;
  /** Commit only these paths. */
  paths?: Paths | undefined;
  /** Sign with the configured key, or the one given. */
  sign?: boolean | string | undefined;
  signoff?: boolean | undefined;
  /** Skip the pre-commit and commit-msg hooks. */
  noVerify?: boolean | undefined;
  trailers?: Record<string, string> | undefined;
}
export interface DescribeOptions {
  /** Use lightweight tags as well. */
  tags?: boolean | undefined;
  /** Fall back to a short id. */
  always?: boolean | undefined;
  /** Describe HEAD, and add "-dirty" when files have changed. */
  dirty?: boolean | undefined;
  /** Only tags that match one of these patterns, such as "v*". */
  match?: string | readonly string[] | undefined;
  exclude?: string | readonly string[] | undefined;
  /** Digits of the id. 0 leaves only the tag. */
  abbrev?: number | undefined;
  firstParent?: boolean | undefined;
}
export interface MergeOptions extends Stoppable {
  message?: string | undefined;
  fastForward?: "allow" | "never" | "only" | undefined;
  squash?: boolean | undefined;
  noCommit?: boolean | undefined;
  strategy?: string | undefined;
  strategyOptions?: string | readonly string[] | undefined;
  allowUnrelatedHistories?: boolean | undefined;
}
export interface RebaseOptions extends Stoppable {
  /** Put the commits here instead of on the upstream. */
  onto?: string | undefined;
  /** Switch to this branch first. */
  branch?: string | undefined;
  autosquash?: boolean | undefined;
  rebaseMerges?: boolean | undefined;
  /** Move the branches that point into the commits along. */
  updateRefs?: boolean | undefined;
  /** Shell command to run after each commit. */
  exec?: string | undefined;
}
export interface CherryPickOptions extends Stoppable {
  /** Name the original commit in the message. */
  recordOrigin?: boolean | undefined;
  /** For merges: the number of the parent to compare with. */
  mainline?: number | undefined;
  noCommit?: boolean | undefined;
}
export type RevertOptions = Omit<CherryPickOptions, "recordOrigin">;
export interface StashOptions {
  message?: string | undefined;
  includeUntracked?: boolean | undefined;
  /** Leave what is staged where it is. */
  keepIndex?: boolean | undefined;
  /** Only what is staged. */
  staged?: boolean | undefined;
  paths?: Paths | undefined;
}
export interface FetchOptions extends Stoppable {
  remote?: string | undefined;
  /** One or more refspecs. Omit for the configured defaults. */
  refspecs?: string | readonly string[] | undefined;
  prune?: boolean | undefined;
  tags?: boolean | undefined;
  depth?: number | undefined;
  unshallow?: boolean | undefined;
  /** From every remote. Cannot be combined with remote or refspecs. */
  all?: boolean | undefined;
  force?: boolean | undefined;
}
export interface PullOptions extends Stoppable {
  remote?: string | undefined;
  branch?: string | undefined;
  rebase?: boolean | undefined;
  fastForwardOnly?: boolean | undefined;
}
export interface PushOptions extends Stoppable {
  remote?: string | undefined;
  /** One or more refspecs. Omit for the configured defaults. */
  refspecs?: string | readonly string[] | undefined;
  /** "lease" refuses when the remote moved since the last fetch. */
  force?: boolean | "lease" | undefined;
  tags?: boolean | undefined;
  setUpstream?: boolean | undefined;
  delete?: boolean | undefined;
  /** Change every ref or none. */
  atomic?: boolean | undefined;
  dryRun?: boolean | undefined;
  /** Texts for the hooks of the server. */
  pushOptions?: string | readonly string[] | undefined;
}
