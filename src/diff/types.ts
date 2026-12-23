import type { Oid } from "../objects/hash.js";
import type { BStr } from "../util/bytes.js";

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
  /** Read from this absolute path instead (work-tree files of `--no-index`). */
  file?: BStr;
  /** Content comes from the work tree at `path`, through the clean filters. */
  worktree?: boolean;
  /** Intent-to-add entry seen from the index. */
  intent?: boolean;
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
  /** Renames that use this source, kept for copy detection. */
  renameUsed?: number;
  /** Both sides equal; only -C --find-copies-harder keeps such pairs, as possible sources. */
  unmodified?: boolean;
}

export const MAX_SCORE = 60000;
export const DIRTY_MODIFIED = 1;
export const DIRTY_UNTRACKED = 2;
export const DIRTY_COMMITS = 4;

export type DiffFormat = "raw" | "patch" | "stat" | "numstat" | "shortstat" | "dirstat" | "summary" | "name-only" | "name-status" | "check" | "no-output";
