import type { BStr } from "../util/bytes.js";
import type { XdiffOptions } from "../diff/xdiff.js";
import { pending } from "../util/pending.js";

export interface Merge3Options extends XdiffOptions {
  /** Names after the markers. */
  labels?: { ours?: BStr; base?: BStr; theirs?: BStr };
  style?: "merge" | "diff3" | "zdiff3";
  favor?: "ours" | "theirs" | "union" | null;
  markerSize?: number;
  /** How hard to shrink conflicts; merges use "zealous", merge-file "zealous-alnum". */
  level?: "minimal" | "eager" | "zealous" | "zealous-alnum";
}
export interface Merge3Result {
  text: Uint8Array;
  conflicts: number;
}
/** Merge two descendants of a text line by line. */
export function merge3(_base: Uint8Array, _ours: Uint8Array, _theirs: Uint8Array, _o: Merge3Options = {}): Merge3Result {
  return pending("three-way merge");
}
