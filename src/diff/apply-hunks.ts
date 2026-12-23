import type { BStr } from "../util/bytes.js";

/** Applying hunks to a text that may differ from the one they were made for. */

/** A change with the lines around it. Lines keep their newline. */
export interface TextHunk {
  /** Number of the first old line, from 1; for no old lines at all, the line before. */
  start: number;
  /** The same for the new lines. */
  newStart: number;
  before: BStr[];
  after: BStr[];
  /** Unchanged lines at both ends. */
  lead: number;
  trail: number;
}

export const reversed = (h: TextHunk): TextHunk => ({ ...h, start: h.newStart, newStart: h.start, before: h.after, after: h.before });

function fits(lines: readonly BStr[], at: number, want: readonly BStr[]): boolean {
  for (let i = 0; i < want.length; i++) if (lines[at + i] !== want[i]) return false;
  return true;
}

/** Where a hunk belongs: the place nearest to `guess` that has all its old lines, or -1. */
function findPlace(lines: readonly BStr[], h: TextHunk, guess: number, from: number): number {
  const last = lines.length - h.before.length;
  const ok = (at: number): boolean => at >= from && at <= last && fits(lines, at, h.before);
  // A hunk without lines to go by on one side touches that end of the text.
  const first = h.start <= 1;
  if (h.trail === 0) return ok(last) && (!first || last === 0) ? last : -1;
  if (first) return ok(0) ? 0 : -1;
  for (let d = 0; guess - d >= from || guess + d <= last; d++) {
    if (ok(guess - d)) return guess - d;
    if (ok(guess + d)) return guess + d;
  }
  return -1;
}

/** The text with all hunks applied, or the number of the first hunk that does not fit. */
export function applyHunks(lines: readonly BStr[], hunks: readonly TextHunk[]): BStr[] | number {
  const out: BStr[] = [];
  let from = 0;
  let shift = 0;
  for (let i = 0; i < hunks.length; i++) {
    const h = hunks[i]!;
    const guess = (h.before.length ? h.start - 1 : h.start) + shift;
    const at = findPlace(lines, h, guess, from);
    if (at < 0) return i;
    for (; from < at; from++) out.push(lines[from]!);
    for (const l of h.after) out.push(l);
    from += h.before.length;
    shift += at - guess;
  }
  for (; from < lines.length; from++) out.push(lines[from]!);
  return out;
}
