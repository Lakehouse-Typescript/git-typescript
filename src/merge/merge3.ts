import { diffLines, lineKey, type Change, type XdiffOptions } from "../diff/xdiff.js";
import { bin, splitLines, unbin, type BStr } from "../util/bytes.js";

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

type Lines = readonly BStr[];
/** Half-open range of lines. */
interface Span {
  from: number;
  to: number;
}
/** A stretch of the three texts that differs. Whatever lies between two of them is common. */
interface Region {
  kind: "ours" | "theirs" | "conflict";
  base: Span;
  ours: Span;
  theirs: Span;
}

const size = (s: Span): number => s.to - s.from;
export const DEFAULT_MARKER_SIZE = 7;
/** Conflicts with at most this many common lines in between are shown as one. */
const JOIN_GAP = 3;

class LineMerge {
  constructor(
    private readonly base: Lines,
    private readonly ours: Lines,
    private readonly theirs: Lines,
    private readonly o: Merge3Options,
  ) {}

  private same(a: BStr, b: BStr): boolean {
    return a === b || lineKey(a, this.o) === lineKey(b, this.o);
  }
  private equalSpans(ours: Span, theirs: Span): boolean {
    if (size(ours) !== size(theirs)) return false;
    for (let i = 0; i < size(ours); i++) if (!this.same(this.ours[ours.from + i]!, this.theirs[theirs.from + i]!)) return false;
    return true;
  }

  /** Line up the changes of both sides; changes that touch each other belong together. */
  regions(mine: readonly Change[], yours: readonly Change[]): Region[] {
    const out: Region[] = [];
    let i = 0;
    let j = 0;
    // How far each side's line numbers are ahead of the base.
    let da = 0;
    let db = 0;
    while (i < mine.length || j < yours.length) {
      const m = mine[i];
      const y = yours[j];
      if (m && (!y || m.a + m.aLen < y.a)) {
        out.push({ kind: "ours", base: { from: m.a, to: m.a + m.aLen }, ours: { from: m.b, to: m.b + m.bLen }, theirs: { from: m.a + db, to: m.a + m.aLen + db } });
        da += m.bLen - m.aLen;
        i++;
        continue;
      }
      if (y && (!m || y.a + y.aLen < m.a)) {
        out.push({ kind: "theirs", base: { from: y.a, to: y.a + y.aLen }, ours: { from: y.a + da, to: y.a + y.aLen + da }, theirs: { from: y.b, to: y.b + y.bLen } });
        db += y.bLen - y.aLen;
        j++;
        continue;
      }
      const base = { from: Math.min(m!.a, y!.a), to: Math.max(m!.a + m!.aLen, y!.a + y!.aLen) };
      const ours = base.from + da;
      const theirs = base.from + db;
      const alike = m!.a === y!.a && m!.aLen === y!.aLen;
      da += m!.bLen - m!.aLen;
      db += y!.bLen - y!.aLen;
      i++;
      j++;
      for (;;) {
        const mn = mine[i];
        const yn = yours[j];
        if (mn && mn.a <= base.to) {
          base.to = Math.max(base.to, mn.a + mn.aLen);
          da += mn.bLen - mn.aLen;
          i++;
        } else if (yn && yn.a <= base.to) {
          base.to = Math.max(base.to, yn.a + yn.aLen);
          db += yn.bLen - yn.aLen;
          j++;
        } else break;
      }
      const r: Region = { kind: "conflict", base, ours: { from: ours, to: base.to + da }, theirs: { from: theirs, to: base.to + db } };
      if (this.o.level !== "minimal" && alike && this.equalSpans(r.ours, r.theirs)) r.kind = "ours";
      out.push(r);
    }
    return out;
  }

  /** Take lines both sides agree on out of the conflicts. */
  shrink(regions: readonly Region[]): Region[] {
    const out: Region[] = [];
    for (const r of regions) {
      if (r.kind !== "conflict" || size(r.ours) === 0 || size(r.theirs) === 0) {
        out.push(r);
        continue;
      }
      const diff = diffLines(this.ours.slice(r.ours.from, r.ours.to), this.theirs.slice(r.theirs.from, r.theirs.to), { ...this.o, indentHeuristic: false });
      if (diff.length === 0) {
        out.push({ ...r, kind: "ours" });
        continue;
      }
      for (const d of diff) {
        out.push({
          kind: "conflict",
          base: r.base,
          ours: { from: r.ours.from + d.a, to: r.ours.from + d.a + d.aLen },
          theirs: { from: r.theirs.from + d.b, to: r.theirs.from + d.b + d.bLen },
        });
      }
    }
    return out;
  }

  /** Move common lines at both ends of each conflict outside, for zdiff3. */
  trim(regions: readonly Region[]): void {
    for (const r of regions) {
      if (r.kind !== "conflict") continue;
      const a = r.ours;
      const b = r.theirs;
      while (size(a) > 0 && size(b) > 0 && this.same(this.ours[a.from]!, this.theirs[b.from]!)) {
        a.from++;
        b.from++;
      }
      while (size(a) > 0 && size(b) > 0 && this.same(this.ours[a.to - 1]!, this.theirs[b.to - 1]!)) {
        a.to--;
        b.to--;
      }
    }
  }

  /** Join conflicts with so little between them that separate markers would only add noise. */
  join(regions: readonly Region[], noise: boolean): Region[] {
    const out: Region[] = [];
    for (const r of regions) {
      const last = out[out.length - 1];
      if (last?.kind === "conflict" && r.kind === "conflict") {
        const gap = this.ours.slice(last.ours.to, r.ours.from);
        if (gap.length <= JOIN_GAP || (noise && !gap.some((l) => /[0-9A-Za-z]/.test(l)))) {
          last.ours = { from: last.ours.from, to: r.ours.to };
          last.theirs = { from: last.theirs.from, to: r.theirs.to };
          last.base = { from: last.base.from, to: r.base.to };
          continue;
        }
      }
      out.push({ ...r });
    }
    return out;
  }

  run(): { out: BStr[]; conflicts: number } {
    const o = { ...this.o, indentHeuristic: false };
    const mine = diffLines(this.base, this.ours, o);
    if (mine.length === 0) return { out: [...this.theirs], conflicts: 0 };
    const yours = diffLines(this.base, this.theirs, o);
    if (yours.length === 0) return { out: [...this.ours], conflicts: 0 };
    const level = this.o.level ?? "zealous";
    const style = this.o.style ?? "merge";
    let regions = this.regions(mine, yours);
    if (style === "zdiff3") this.trim(regions);
    else if (style === "merge" && (level === "zealous" || level === "zealous-alnum")) {
      regions = this.join(this.shrink(regions), level === "zealous-alnum");
    }
    return this.render(regions, style);
  }

  private render(regions: readonly Region[], style: "merge" | "diff3" | "zdiff3"): { out: BStr[]; conflicts: number } {
    const { favor, labels = {} } = this.o;
    const n = this.o.markerSize ?? DEFAULT_MARKER_SIZE;
    const out: BStr[] = [];
    let conflicts = 0;
    let at = 0;
    const copy = (from: Lines, s: Span): void => {
      for (let i = s.from; i < s.to; i++) out.push(from[i]!);
    };
    /** A side whose last line lacks a newline gets one, so that the marker stands alone. */
    const whole = (from: Lines, s: Span, eol: BStr): void => {
      copy(from, s);
      const l = out.length - 1;
      if (size(s) > 0 && !out[l]!.endsWith("\n")) out[l] += eol;
    };
    for (const r of regions) {
      copy(this.ours, { from: at, to: r.ours.from });
      at = r.ours.to;
      const take = r.kind === "conflict" ? (favor ?? null) : r.kind;
      if (take === "ours") copy(this.ours, r.ours);
      else if (take === "theirs") copy(this.theirs, r.theirs);
      else {
        const eol = this.eol(r);
        if (take === "union") {
          whole(this.ours, r.ours, eol);
          copy(this.theirs, r.theirs);
          continue;
        }
        conflicts++;
        const mark = (c: string, label?: BStr): BStr => c.repeat(n) + (label ? ` ${label}` : "") + eol;
        out.push(mark("<", labels.ours));
        whole(this.ours, r.ours, eol);
        if (style !== "merge") {
          out.push(mark("|", labels.base));
          whole(this.base, r.base, eol);
        }
        out.push(mark("="));
        whole(this.theirs, r.theirs, eol);
        out.push(mark(">", labels.theirs));
      }
    }
    copy(this.ours, { from: at, to: this.ours.length });
    return { out, conflicts };
  }

  /** Line ending for the markers around a conflict: CRLF only when no side speaks against it. */
  private eol(r: Region): BStr {
    const crlf = (l: Lines, at: number): boolean | null => {
      let i = Math.max(at, 0);
      if (i < l.length && !l[i]!.endsWith("\n")) i--;
      return l[i]?.endsWith("\r\n") ?? null;
    };
    const yes = crlf(this.ours, r.ours.from - 1) !== false && crlf(this.theirs, r.theirs.from - 1) !== false && crlf(this.base, 0) === true;
    return yes ? "\r\n" : "\n";
  }
}

/** Merge two descendants of a text line by line. */
export function merge3(base: Uint8Array, ours: Uint8Array, theirs: Uint8Array, o: Merge3Options = {}): Merge3Result {
  const m = new LineMerge(splitLines(bin(base)), splitLines(bin(ours)), splitLines(bin(theirs)), o);
  const { out, conflicts } = m.run();
  return { text: unbin(out.join("")), conflicts };
}
