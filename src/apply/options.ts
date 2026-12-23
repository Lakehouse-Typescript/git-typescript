import type { BStr } from "../util/bytes.js";
import type { WhitespaceAction } from "./types.js";

export interface ApplyOptions {
  /** Directories to take off the names; null when nobody said. */
  strip: number | null;
  /** Directory to put before all names. */
  root: BStr;
  /** Which files to take: the first rule that matches decides. */
  only: { pattern: BStr; include: boolean }[];
  reverse: boolean;
  /** Do it; otherwise only look whether it could be done, or not even that. */
  apply: boolean;
  check: boolean;
  /** Keep the index in step with the files. */
  index: boolean;
  /** Change the index only. */
  cached: boolean;
  intentToAdd: boolean;
  threeWay: boolean;
  favor: "ours" | "theirs" | "union" | null;
  /** Leave hunks that do not fit in files of their own. */
  reject: boolean;
  whitespace: WhitespaceAction;
  /** Show no more than this many whitespace errors; null for all. */
  showErrors: number | null;
  ignoreSpace: boolean;
  /** Lines of context that must match at least; null for all. */
  context: number | null;
  zeroContext: boolean;
  allowOverlap: boolean;
  noAdd: boolean;
  inaccurateEof: boolean;
  recount: boolean;
  unsafePaths: boolean;
  allowEmpty: boolean;
  /** Directory that names count from; null for the one the user is in. */
  prefix: BStr | null;
  /** Another index to work with. */
  indexFile: BStr | null;
  /** Write an index with the blobs that the patch was made for to this file. */
  fakeAncestor: BStr | null;
  stat: boolean;
  numstat: boolean;
  summary: boolean;
  nul: boolean;
  /** -1 says nothing at all, 1 tells about every file. */
  verbosity: -1 | 0 | 1;
}

export function applyDefaults(): ApplyOptions {
  return {
    strip: null, root: "", only: [], reverse: false, apply: true, check: false, index: false, cached: false, intentToAdd: false,
    threeWay: false, favor: null, reject: false, whitespace: "warn", showErrors: 5, ignoreSpace: false, context: null,
    zeroContext: false, allowOverlap: false, noAdd: false, inaccurateEof: false, recount: false, unsafePaths: false, allowEmpty: false,
    prefix: null, indexFile: null, fakeAncestor: null, stat: false, numstat: false, summary: false, nul: false, verbosity: 0,
  };
}
