import { splitLines, type BStr } from "../util/bytes.js";
import { posixRegExp } from "../util/regex.js";
import type { DiffDriver } from "./driver.js";
import { makeHunks, type Hunk } from "./hunks.js";
import type { DiffOptions } from "./options.js";
import { lineOptions } from "./pickaxe.js";
import { diffLines, type Change } from "./xdiff.js";

/** Two texts, line by line, with the changes between them. */
export interface TextDiff {
  a: BStr[];
  b: BStr[];
  changes: Change[];
  /** Changes that the options say to pass over; undefined when there are none. */
  ignorable?: boolean[];
}

export function compareText(before: BStr, after: BStr, opts: DiffOptions, driver: DiffDriver | null): TextDiff {
  const a = splitLines(before);
  const b = splitLines(after);
  const changes = diffLines(a, b, lineOptions(opts, driver));
  const t: TextDiff = { a, b, changes };
  if (opts.ignoreBlankLines || opts.ignoreRegex.length) t.ignorable = changes.map(passer(a, b, opts));
  return t;
}

function passer(a: readonly BStr[], b: readonly BStr[], opts: DiffOptions): (c: Change) => boolean {
  const loose = opts.wsAll || opts.wsChange || opts.wsAtEol || opts.wsCrAtEol;
  const blank = (l: BStr): boolean => (loose ? /^[\t\n\r ]*$/.test(l) : l.length <= 1);
  const res = opts.ignoreRegex.map((r) => posixRegExp(r, { extended: true, utf8: opts.utf8 }));
  // The newline belongs to the line, so "^$" matches after it.
  const known = (l: BStr): boolean => res.some((r) => r.test(l));
  const every = (c: Change, f: (l: BStr) => boolean): boolean => {
    for (let i = 0; i < c.aLen; i++) if (!f(a[c.a + i]!)) return false;
    for (let i = 0; i < c.bLen; i++) if (!f(b[c.b + i]!)) return false;
    return true;
  };
  return (c) => (opts.ignoreBlankLines && every(c, blank)) || (res.length > 0 && every(c, known));
}

export function hunksOf(t: TextDiff, opts: DiffOptions, driver: DiffDriver | null, context = opts.context): Hunk[] {
  return makeHunks(t.a, t.b, t.changes, { context, interHunk: opts.interHunk, functionContext: opts.functionContext, func: driver?.func ?? null }, t.ignorable);
}

/** Lines added and deleted, counting only what a patch would show. */
export function countLines(t: TextDiff, opts: DiffOptions): { added: number; deleted: number } {
  let added = 0;
  let deleted = 0;
  const add = (l: readonly Change[]): void => {
    for (const c of l) {
      added += c.bLen;
      deleted += c.aLen;
    }
  };
  if (t.ignorable?.some((x) => x)) for (const h of makeHunks(t.a, t.b, t.changes, { context: opts.context, interHunk: opts.interHunk, functionContext: false, func: null }, t.ignorable)) add(h.changes);
  else add(t.changes);
  return { added, deleted };
}
