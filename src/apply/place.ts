import { isBlankLine, type WsRule } from "../diff/whitespace.js";
import type { BStr } from "../util/bytes.js";
import { fixLine } from "./fix.js";
import type { PatchHunk } from "./types.js";

/** Putting hunks into a text. */

export interface FitRules {
  /** Whitespace rule of the file when errors are mended, for lines that come in and to recognize old ones. */
  fix: WsRule | null;
  /** Errors were seen, so that new lines need mending. */
  mend: boolean;
  /** The rule when blank lines at the end of the file count as errors. */
  blankAtEof: boolean;
  /** Runs of whitespace are all the same. */
  ignoreSpace: boolean;
  /** Lines of context that have to match at least; null for all of them. */
  context: number | null;
  zeroContext: boolean;
  allowOverlap: boolean;
  /** Leave out the additions. */
  noAdd: boolean;
  inaccurateEof: boolean;
}

export interface Placed {
  /** Where the hunk went, from 0, and where it was expected. */
  at: number;
  expected: number;
  lead: number;
  trail: number;
  /** Lines of context had to be dropped. */
  reduced: boolean;
  /** Which of the hunk's lines, from 1, is where new blank lines at the end of the file start; 0 for none. */
  blankTail: number;
}

interface NewLine {
  text: BStr;
  /** Number of the old line it stands for, or -1. */
  from: number;
}

const squeezed = (l: BStr): BStr => l.replace(/\r?\n?$/, "").replace(/[ \t\r]+/g, " ");

/** The end of a hunk without a newline goes with any line that has only whitespace after it. */
const startsLine = (line: BStr, start: BStr): boolean => !start.endsWith("\n") && line.startsWith(start) && isBlankLine(line.slice(start.length));

/** A text that takes one hunk after the other. */
export class PatchedText {
  /** Lines that belong to a hunk already in place. */
  private readonly taken: boolean[];
  private readonly forms = new Map<BStr, BStr>();

  constructor(
    readonly lines: BStr[],
    private readonly rules: FitRules,
  ) {
    this.taken = new Array<boolean>(lines.length).fill(false);
  }

  /** What two lines have in common when whitespace does not matter as such. */
  private form(line: BStr): BStr {
    let f = this.forms.get(line);
    if (f === undefined) this.forms.set(line, (f = this.rules.ignoreSpace ? squeezed(line) : fixLine(line, this.rules.fix!)));
    return f;
  }

  /** Whether the old lines are at a place: "exact", "loose" when only their forms agree. */
  private fits(old: readonly BStr[], at: number, atStart: boolean, atEnd: boolean): "exact" | "loose" | null {
    const { lines, taken, rules } = this;
    if (atStart && at !== 0) return null;
    const room = lines.length - at;
    let have = old.length;
    if (have > room) {
      // Blank lines at the end may have been taken away as errors before.
      if (!rules.fix || !rules.blankAtEof || room < 0) return null;
      have = room;
    } else if (atEnd && have !== room) return null;
    if (!rules.allowOverlap) for (let i = 0; i < have; i++) if (taken[at + i]) return null;
    let i = 0;
    while (i < have && lines[at + i] === old[i]) i++;
    if (i === old.length || (i === old.length - 1 && !atEnd && i < have && startsLine(lines[at + i]!, old[i]!))) return "exact";
    if (!rules.ignoreSpace && !rules.fix) return null;
    for (; i < have; i++) if (this.form(lines[at + i]!) !== this.form(old[i]!)) return null;
    if (have < old.length) {
      if (!old.slice(0, have).some((l) => !isBlankLine(l))) return null;
      for (i = have; i < old.length; i++) if (!isBlankLine(old[i]!)) return null;
    }
    return "loose";
  }

  private search(old: readonly BStr[], expected: number, atStart: boolean, atEnd: boolean): { at: number; how: "exact" | "loose" } | null {
    const { length } = this.lines;
    let start = expected;
    if (atStart) start = 0;
    else if (atEnd) start = length - old.length;
    if (start < 0 || start > length) start = length;
    for (let d = 0; start - d >= 0 || start + d <= length; d++) {
      for (const at of d ? [start + d, start - d] : [start]) {
        if (at < 0 || at > length) continue;
        const how = this.fits(old, at, atStart, atEnd);
        if (how) return { at, how };
      }
    }
    return null;
  }

  /** Put a hunk in; without a place for it, the lines that were looked for. */
  apply(h: PatchHunk): Placed | BStr {
    const { rules } = this;
    const old: BStr[] = [];
    let now: NewLine[] = [];
    let blank = 0;
    let blankFrom = 0;
    h.lines.forEach((l, i) => {
      const text = l.slice(1);
      const empty = isBlankLine(text);
      if (l[0] !== "+") {
        if (l[0] === " ") now.push({ text, from: old.length });
        old.push(text);
        if (!(l[0] === " " && empty)) blank = 0;
        return;
      }
      if (rules.noAdd) return;
      now.push({ text: rules.fix && rules.mend ? fixLine(text, rules.fix) : text, from: -1 });
      if (!empty || !text.endsWith("\n")) blank = 0;
      else if (blank++ === 0) blankFrom = i + 1;
    });
    if (rules.inaccurateEof && old.length && now.length && old[old.length - 1]!.endsWith("\n") && now[now.length - 1]!.text.endsWith("\n")) {
      old[old.length - 1] = old[old.length - 1]!.slice(0, -1);
      now[now.length - 1]!.text = now[now.length - 1]!.text.slice(0, -1);
    }

    const wanted = old.join("");
    let { lead, trail } = h;
    let atStart = h.oldStart === 0 || (h.oldStart === 1 && !rules.zeroContext);
    let atEnd = !rules.zeroContext && trail === 0;
    // Hunks without context on either side may have to share the start with others.
    if (rules.allowOverlap && atEnd) atStart = false;
    let expected = h.newStart ? h.newStart - 1 : 0;
    const least = rules.context ?? Infinity;
    let place = this.search(old, expected, atStart, atEnd);
    while (!place) {
      if (lead <= least && trail <= least) return wanted;
      if (atStart || atEnd) atStart = atEnd = false;
      else {
        // The longer side loses a line, both when they are equal.
        const front = lead >= trail;
        const back = trail >= lead;
        if (front) {
          old.shift();
          now.shift();
          for (const n of now) if (n.from >= 0) n.from--;
          expected--;
          lead--;
        }
        if (back) {
          old.pop();
          now.pop();
          trail--;
        }
      }
      place = this.search(old, expected, atStart, atEnd);
    }

    const { at } = place;
    let blankTail = 0;
    if (blank && rules.blankAtEof && at + old.length >= this.lines.length) {
      blankTail = blankFrom;
      if (rules.fix) now = now.slice(0, Math.max(0, now.length - blank));
    }
    const put = now.map((n) => (place!.how === "exact" || n.from < 0 ? n.text : this.keep(n, old, at)));
    const gone = Math.min(old.length, this.lines.length - at);
    this.lines.splice(at, gone, ...put);
    this.taken.splice(at, gone, ...new Array<boolean>(put.length).fill(true));
    return { at, expected, lead, trail, reduced: lead !== h.lead || trail !== h.trail, blankTail };
  }

  /** The text of an unchanged line whose whitespace differed. */
  private keep(n: NewLine, old: readonly BStr[], at: number): BStr {
    const here = this.lines[at + n.from];
    if (this.rules.ignoreSpace) return here ?? n.text;
    return fixLine(old[n.from]!, this.rules.fix!);
  }
}
