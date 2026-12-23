import type { Output } from "../util/io.js";
import type { BStr } from "../util/bytes.js";
import { pending } from "../util/pending.js";
import type { DiffContext } from "./diffcore.js";
import type { DiffOptions } from "./options.js";
import type { DiffPair } from "./types.js";

export interface ShowContext extends DiffContext {
  out: Output;
}
export interface FileStat {
  path: BStr;
  /** Old name of a rename or copy. */
  from?: BStr;
  added: number;
  deleted: number;
  binary: boolean;
  pair: DiffPair;
}

/** Print pairs that went through `diffcore`, in every format the options ask for. */
export function showDiff(_pairs: DiffPair[], _opts: DiffOptions, _cx: ShowContext): void {
  pending("diff output");
}
/** Added and deleted lines per file. */
export function diffStat(_pairs: DiffPair[], _opts: DiffOptions, _cx: DiffContext = {}): FileStat[] {
  return pending("diffstat");
}
/** The status a diff command exits with: 1 for differences with --exit-code, 2 for --check, 3 for both. */
export function diffStatus(opts: DiffOptions): number {
  const { found } = opts;
  return (opts.exitCode && found.changes ? 1 : 0) | (opts.has("check") && found.checkFailed ? 2 : 0);
}
