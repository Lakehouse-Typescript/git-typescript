import type { BStr } from "../util/bytes.js";
import { splitLines } from "../util/bytes.js";

/** The parts of a patch that can be chosen one by one. */

/** A line of a patch, as it is and as the user sees it. */
export interface Line {
  text: BStr;
  shown: BStr;
}

/** Lines of one side; `start` is the line before when there are none. */
interface Range {
  start: number;
  count: number;
}

export interface Place {
  old: Range;
  new: Range;
}

export interface Hunk {
  /** Where the lines are; null for what is no text: a change of the mode, or a file that comes or goes. */
  place: Place | null;
  /** The first line the way the user sees it, when it shows no place. */
  heading: BStr | null;
  /** What stands in the heading behind the place. */
  section: Line;
  lines: Line[];
  /** What the user said. */
  use: boolean | null;
}

export interface FileChange {
  kind: "change" | "deletion" | "addition";
  /** The lines above all hunks. */
  header: Line[];
  hunks: Hunk[];
}

const HEADING = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
/** What the user sees before the section: colors and what a filter puts in front. */
const SHOWN_HEADING = /^.*?@@ -[\d,]+ \+[\d,]+ @@/;

/** The place that the first line of a hunk tells, or null. */
export function parsePlace(line: BStr): { place: Place; section: BStr } | null {
  const m = HEADING.exec(line);
  if (!m) return null;
  const range = (start: string, count: string | undefined): Range => ({ start: Number(start), count: count === undefined ? 1 : Number(count) });
  return { place: { old: range(m[1]!, m[2]), new: range(m[3]!, m[4]) }, section: line.slice(m[0].length).replace(/\n$/, "") };
}

export function placeText(p: Place): BStr {
  const side = (r: Range): BStr => (r.count === 1 ? String(r.start) : `${r.start},${r.count}`);
  return `@@ -${side(p.old)} +${side(p.new)} @@`;
}

// After editing there may be other lines, which count as nothing.
const inOld = (l: Line): boolean => /^[- \n]/.test(l.text);
const inNew = (l: Line): boolean => /^[+ \n]/.test(l.text);
const isChange = (l: Line): boolean => l.text[0] === "+" || l.text[0] === "-";

/** Set the counts from the lines. */
export function recount(h: Hunk): void {
  if (!h.place) return;
  h.place.old.count = h.lines.filter(inOld).length;
  h.place.new.count = h.lines.filter(inNew).length;
}

/** Take a diff apart. `shown` is the same diff the way the user sees it, line for line. */
export function parseDiff(text: BStr, shown: BStr): { files: FileChange[]; binaries: number } | null {
  const texts = splitLines(text);
  const views = splitLines(shown);
  if (texts.length !== views.length) return null;
  const files: FileChange[] = [];
  let binaries = 0;
  let at = 0;
  const next = (): Line => ({ text: texts[at]!, shown: views[at++]! });
  while (at < texts.length) {
    const header = [next()];
    while (at < texts.length && !/^(?:@@ |diff )/.test(texts[at]!)) header.push(next());
    const hunks: Line[][] = [];
    while (at < texts.length && texts[at]!.startsWith("@@ ")) {
      const lines = [next()];
      while (at < texts.length && !/^(?:@@ |diff )/.test(texts[at]!)) lines.push(next());
      hunks.push(lines);
    }
    const f = fileChange(header, hunks);
    const binary = header.some((l) => l.text.startsWith("Binary files "));
    if (binary && f.kind !== "deletion" && !f.hunks[0]?.lines[0]?.text.startsWith("old mode ")) binaries++;
    else files.push(f);
  }
  return { files, binaries };
}

function textHunk([heading, ...lines]: Line[]): Hunk {
  const { place, section } = parsePlace(heading!.text)!;
  const known = SHOWN_HEADING.exec(heading!.shown);
  const shown = known ? heading!.shown.slice(known[0].length).replace(/\n$/, "") : "";
  return { place, heading: known ? null : heading!.shown, section: { text: section, shown }, lines, use: null };
}
const otherHunk = (lines: Line[]): Hunk => ({ place: null, heading: null, section: { text: "", shown: "" }, lines, use: null });

/** `hunks` are the lines of each with the heading. */
function fileChange(header: Line[], hunks: Line[][]): FileChange {
  if (header.some((l) => l.text.startsWith("deleted file mode "))) {
    return { kind: "deletion", header: header.slice(0, 1), hunks: [otherHunk([...header.slice(1), ...hunks.flat()])] };
  }
  const texts = hunks.map(textHunk);
  if (header.some((l) => l.text.startsWith("new file mode "))) return { kind: "addition", header, hunks: texts.length ? texts : [otherHunk([])] };
  const isMode = (l: Line): boolean => /^(?:old|new) mode /.test(l.text);
  const modes = header.filter(isMode);
  return { kind: "change", header: header.filter((l) => !isMode(l)), hunks: modes.length ? [otherHunk(modes), ...texts] : texts };
}

/** Where changes begin that have unchanged lines before them. */
function* groups(h: Hunk): Generator<{ from: number; gap: number }> {
  let gap = 0;
  let changed = false;
  for (const [i, l] of h.lines.entries()) {
    if (isChange(l)) {
      if (gap && changed) yield { from: i, gap };
      gap = 0;
      changed = true;
    } else if (l.text[0] !== "\\") gap++;
  }
}

export function canSplit(h: Hunk): boolean {
  return h.place !== null && !groups(h).next().done;
}

/** Cut a hunk wherever unchanged lines lie between changes; both neighbours keep those lines. */
export function split(h: Hunk, reset: BStr): Hunk[] {
  const out: Hunk[] = [];
  const later: Line = { text: "", shown: reset };
  let first = 0;
  let { old, new: neu } = h.place!;
  const add = (to: number): void => {
    const part: Hunk = { place: { old: { ...old }, new: { ...neu } }, heading: null, section: out.length ? later : h.section, lines: h.lines.slice(first, to), use: null };
    recount(part);
    out.push(part);
  };
  for (const { from, gap } of groups(h)) {
    add(from);
    const { place } = out[out.length - 1]!;
    old = { start: place!.old.start + place!.old.count - gap, count: 0 };
    neu = { start: place!.new.start + place!.new.count - gap, count: 0 };
    first = from - gap;
  }
  add(h.lines.length);
  return out;
}

/** The patch with some of the hunks, to be applied backwards if `reverse`; null when there are none. */
export function patchOf(f: FileChange, reverse: boolean, wanted: (h: Hunk) => boolean): BStr | null {
  const used = f.hunks.filter(wanted);
  if (!used.length) return null;
  const [name, ...rest] = f.header.map((l) => l.text);
  const texts = used.filter((h) => h.place);
  const extra = used.filter((h) => !h.place).flatMap((h) => h.lines.map((l) => l.text));
  const out = [name!, ...extra];
  if (texts.length || f.kind === "addition") out.push(...rest);
  // The lines that are there already must be named exactly; the others move with what is left out.
  let shift = 0;
  for (const h of joined(texts, reverse)) {
    const old = { ...h.place!.old };
    const neu = { ...h.place!.new };
    const grown = neu.count - old.count;
    if (reverse) old.start = moved(neu, old, -shift);
    else neu.start = moved(old, neu, shift);
    shift += grown;
    out.push(placeText({ old, new: neu }) + h.section.text + "\n", ...h.lines.map((l) => l.text));
  }
  return out.join("");
}

/** The first line, or where it would be. */
const firstLine = (r: Range): number => (r.count ? r.start : r.start + 1);

function moved(from: Range, to: Range, by: number): number {
  const first = firstLine(from) + by;
  return to.count ? first : first - 1;
}

/** Hunks that share unchanged lines, as after a split, become one. */
function joined(hunks: readonly Hunk[], reverse: boolean): Hunk[] {
  const out: Hunk[] = [];
  const side = reverse ? "new" : "old";
  const counts = reverse ? inNew : inOld;
  for (const h of hunks) {
    const last = out[out.length - 1];
    const a = last?.place![side];
    const shared = a ? firstLine(a) + a.count - firstLine(h.place![side]) : 0;
    const lines = last && shared > 0 ? join(last.lines, h.lines, shared, counts) : null;
    if (!lines) {
      out.push(h);
      continue;
    }
    const whole: Hunk = { ...last!, place: { old: { ...last!.place!.old }, new: { ...last!.place!.new } }, lines };
    recount(whole);
    out[out.length - 1] = whole;
  }
  return out;
}

/** Overlay the last lines of `a` with the first ones of `b`, `shared` of which are the same lines of the file. */
function join(a: readonly Line[], b: readonly Line[], shared: number, counts: (l: Line) => boolean): Line[] | null {
  let i = a.length;
  for (let n = 0; n < shared && i > 0; ) if (counts(a[--i]!)) n++;
  let j = 0;
  for (let n = 0; n < shared && j < b.length; ) if (counts(b[j++]!)) n++;
  const tail = a.slice(i);
  const head = b.slice(0, j);
  if (!tail.some(isChange)) return [...a.slice(0, i), ...b];
  return head.some(isChange) ? null : [...a, ...b.slice(j)];
}
