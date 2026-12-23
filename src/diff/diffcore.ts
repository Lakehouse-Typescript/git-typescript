import type { WorkTree } from "../worktree/worktree.js";
import { pending } from "../util/pending.js";
import type { DiffOptions } from "./options.js";
import type { DiffPair } from "./types.js";

/** Where to read work-tree content from. */
export interface DiffContext {
  wt?: WorkTree | null;
}

/** Break rewrites, find renames and copies, then pick, filter and order pairs, as the options say. */
export function diffcore(_pairs: DiffPair[], _opts: DiffOptions, _cx: DiffContext = {}): DiffPair[] {
  return pending("diffcore");
}
