import type { Oid } from "../objects/hash.js";
import type { CommitNode } from "../repository.js";
import type { BStr } from "../util/bytes.js";

/** Lines of the final text that some version of a file still has to answer for. */
export interface Entry {
  /** First line in the final text, from 0. */
  line: number;
  count: number;
  /** First line in the version. */
  from: number;
  origin: Origin;
  /** The author is a guess: a commit in between was ignored. */
  ignored: boolean;
  /** Belongs to an ignored commit, as nothing better was found. */
  unblamable: boolean;
}

/** A file in a commit. */
export class Origin {
  /** Lines nobody took yet, in the order of the version. */
  entries: Entry[] = [];
  /** Where the file was before, in the first parent that has it. */
  previous: Origin | null = null;
  /** Some line is known to come from here. */
  blamed = false;

  constructor(
    readonly commit: CommitNode,
    readonly path: BStr,
    readonly mode: number,
    readonly oid: Oid,
  ) {}

  take(more: readonly Entry[]): void {
    if (!more.length) return;
    this.entries.push(...more);
    this.entries.sort((a, b) => a.from - b.from);
  }
}

/** `e` cut down to `count` lines from its line `at` on, as lines of `origin` that start at `from`. */
export function part(e: Entry, at: number, count: number, origin = e.origin, from = e.from + at): Entry {
  return { ...e, line: e.line + at, count, from, origin };
}
