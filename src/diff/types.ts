import type { Oid } from "../objects/hash.js";
import type { BStr } from "../util/bytes.js";
import type { LineRange } from "./line-range.js";

/** One side of a changed path. */
export interface DiffSide {
  path: BStr;
  /** 0 when the file does not exist on this side. */
  mode: number;
  /** Object holding the content; the null id when only the work tree has it. */
  oid: Oid;
  /** Submodule condition: 1 modified content, 2 untracked content, 4 its HEAD moved. */
  dirty: number;
  /** Content, once someone has read it. */
  data?: Uint8Array;
  /** Id of content that is not an object yet, once computed. */
  hashed?: Oid;
  /** Content comes from the work tree at `path`, through the clean filters. */
  worktree?: boolean;
  /** Intent-to-add entry seen from the index. */
  intent?: boolean;
  /** Text made by a textconv program. */
  text?: BStr;
  /** Whether the content counts as binary, once decided. */
  binary?: boolean;
  /** Fetches content that comes from neither the object database nor the work tree. */
  read?: () => Uint8Array;
  /** Name of an ordinary file with that content, as the user gave it. */
  file?: BStr;
}

/** A Added, C Copied, D Deleted, M Modified, R Renamed, T Type changed, U Unmerged, X unknown. */
export type DiffStatus = "A" | "C" | "D" | "M" | "R" | "T" | "U" | "X";

export interface DiffPair {
  one: DiffSide;
  two: DiffSide;
  status: DiffStatus;
  /** Similarity for R and C, dissimilarity for a rewritten M; 0-60000. */
  score: number;
  /** Half of a pair split by -B. */
  broken?: boolean;
  /** Set for renames and copies; shared by all pairs with the same source, which count themselves off to find the last. */
  source?: { uses: number };
  /** A modification so large that it is shown as a deletion and a creation. */
  rewrite?: boolean;
  /** Lines for the header, about how a merge went. */
  remarks?: readonly BStr[];
  /** Only these lines of the new side (with -R the old one) are shown. */
  lines?: readonly LineRange[];
  /** Both sides equal; only -C --find-copies-harder keeps such pairs, as possible sources. */
  unmodified?: boolean;
}

export const MAX_SCORE = 60000;
export const DIRTY_MODIFIED = 1;
export const DIRTY_UNTRACKED = 2;
export const DIRTY_COMMITS = 4;

export type DiffFormat = "raw" | "patch" | "stat" | "numstat" | "shortstat" | "dirstat" | "summary" | "name-only" | "name-status" | "check" | "no-output";
