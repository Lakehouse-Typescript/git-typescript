import { RESET } from "../util/color.js";
import type { BStr } from "../util/bytes.js";
import type { GrepColors } from "./colors.js";
import type { Expression } from "./expression.js";

/** Looking through the lines of files and showing what was found. */

export interface SearchOptions {
  invert: boolean;
  /** Only tell which files have matches, or which have none. */
  list: "matching" | "missing" | null;
  count: boolean;
  quiet: boolean;
  onlyMatching: boolean;
  allMatch: boolean;
  binary: "text" | "skip" | "tell";
  names: boolean;
  lineNumbers: boolean;
  columns: boolean;
  /** End names with NUL. */
  nul: boolean;
  heading: boolean;
  breaks: boolean;
  before: number;
  after: number;
  /** Show the line that names the function a match is in. */
  funcName: boolean;
  /** Show the whole function. */
  funcBody: boolean;
  /** Matches per file; negative for all. */
  most: number;
  colors: GrepColors | null;
}

/** A file or something like it. */
export interface Subject {
  /** As it is to be shown. */
  name: BStr;
  text: BStr;
  isBinary: boolean;
  startsFunction(line: BStr): boolean;
}

type Sign = ":" | "-" | "=";

export class Search {
  /** Something with lines was shown for an earlier file. */
  private shown = false;

  constructor(
    private readonly expr: Expression,
    private readonly o: SearchOptions,
    private readonly write: (s: BStr) => void,
  ) {}

  /** Look through one file. True when it has what is wanted. */
  file(f: Subject): boolean {
    const { o, expr } = this;
    if (o.binary === "skip" && f.isBinary) return false;
    const lines = new Lines(f.text);
    if (o.allMatch && !this.hasAll(lines)) return false;
    const page = new Page(f, lines, expr, o, (s) => this.write(s), this.shown);
    let count = 0;
    const at = { hit: -1, miss: -1 };
    for (const i of this.candidates(lines, () => page.until)) {
      const enough = o.most >= 0 && count >= o.most;
      if (enough && i >= page.until) break;
      at.hit = at.miss = -1;
      if (expr.test(lines.get(i), at) === o.invert || enough) {
        page.miss(i, at.hit + 1);
        continue;
      }
      count++;
      if (o.quiet || o.list) return this.outcome(f, count);
      if (o.count) continue;
      if (o.binary === "tell" && f.isBinary) {
        this.write(`Binary file ${this.paint("filename", f.name)} matches\n`);
        return true;
      }
      page.hit(i, Math.max(o.invert ? at.miss : at.hit, 0) + 1);
    }
    page.end();
    this.shown ||= page.last >= 0;
    return this.outcome(f, count);
  }

  /**
   * Numbers of the lines that may match. `busy`: up to which line everything is shown anyway.
   * A search that finds nothing before the very end may match the empty rest there; git counts that as a line.
   */
  private *candidates(lines: Lines, busy: () => number = () => 0): Generator<number> {
    const { expr, o } = this;
    const scans = expr.patterns.map((p) => p.scan);
    if (o.invert || !expr.isPlain || scans.includes(null)) {
      for (let i = 0; lines.has(i); i++) yield i;
      return;
    }
    const next = (scans as RegExp[]).map((re) => ({ re, at: -1 }));
    for (let i = 0; lines.has(i); i++) {
      const from = lines.start(i);
      let best = Infinity;
      for (const s of next) {
        if (s.at < from) {
          s.re.lastIndex = from;
          s.at = s.re.exec(lines.text)?.index ?? Infinity;
        }
        best = Math.min(best, s.at);
      }
      if (best === Infinity) return;
      if (best < lines.text.length) yield (i = lines.at(best, i));
      else if (busy() >= lines.count) return;
      else yield (i = lines.count);
    }
  }

  private hasAll(lines: Lines): boolean {
    const seen = new Set<number>();
    const at = { hit: -1, miss: -1 };
    for (const i of this.candidates(lines)) {
      this.expr.test(lines.get(i), at, seen);
      if (this.expr.isComplete(seen)) return true;
    }
    return false;
  }

  private outcome(f: Subject, count: number): boolean {
    const { o } = this;
    const found = o.list === "missing" ? count === 0 : count > 0;
    if (!found || o.quiet) return found;
    if (o.list) this.write(this.paint("filename", f.name) + (o.nul ? "\0" : "\n"));
    else if (o.count) this.write((o.names ? this.paint("filename", f.name) + (o.nul ? "\0" : this.paint("separator", ":")) : "") + `${count}\n`);
    return found;
  }

  private paint(slot: keyof GrepColors, s: BStr): BStr {
    const color = this.o.colors?.[slot];
    return color ? color + s + RESET : s;
  }
}

/** The lines of a text by number, from 0. */
class Lines {
  private readonly starts: number[] = [];
  private complete = false;
  constructor(readonly text: BStr) {
    if (text === "") this.complete = true;
    else this.starts.push(0);
  }
  private grow(): boolean {
    if (this.complete) return false;
    const nl = this.text.indexOf("\n", this.starts[this.starts.length - 1]);
    if (nl < 0 || nl + 1 >= this.text.length) {
      this.complete = true;
      return false;
    }
    this.starts.push(nl + 1);
    return true;
  }
  get count(): number {
    while (this.grow());
    return this.starts.length;
  }
  has(i: number): boolean {
    while (i >= this.starts.length) if (!this.grow()) return false;
    return true;
  }
  start(i: number): number {
    return this.starts[i]!;
  }
  get(i: number): BStr {
    if (!this.has(i)) return "";
    const nl = this.text.indexOf("\n", this.starts[i]);
    return this.text.slice(this.starts[i], nl < 0 ? undefined : nl);
  }
  /** The line that a place in the text is in; not before line `i`. */
  at(place: number, i: number): number {
    while (this.starts[this.starts.length - 1]! <= place && this.grow());
    let to = this.starts.length;
    while (to - i > 1) {
      const mid = (i + to) >>> 1;
      if (this.starts[mid]! <= place) i = mid;
      else to = mid;
    }
    return i;
  }
}

/** What is shown for one file. */
class Page {
  /** The last line that was shown. */
  last = -1;
  /** The first line that was not dealt with, and the first one that is no longer wanted for the last match. */
  private next = 0;
  until = 0;

  constructor(
    private readonly f: Subject,
    private readonly lines: Lines,
    private readonly expr: Expression,
    private readonly o: SearchOptions,
    private readonly write: (s: BStr) => void,
    private readonly shownBefore: boolean,
  ) {}

  hit(i: number, column: number): void {
    const { o } = this;
    this.follow(i);
    // The name is looked for above the match, the whole function may well begin with it.
    const above = o.funcName ? this.head(i - 1) : null;
    const start = o.funcBody ? this.head(i) : null;
    let from = Math.max(i - o.before, this.last + 1);
    if (o.funcBody) {
      let top = start ?? this.last + 1;
      // What is said about a function stands before it.
      if (start !== null) while (top > this.last + 1 && !this.isBlank(top - 1) && !this.isFunc(top - 1)) top--;
      from = Math.min(from, top);
    }
    if (above !== null && above < from) this.line(above, "=");
    for (let k = from; k < i; k++) this.line(k, k === above || k === start ? "=" : "-");
    this.line(i, ":", column);
    this.until = i + 1 + o.after;
    if (o.funcBody) {
      let end = i + 1;
      while (this.lines.has(end) && !this.isFunc(end)) end++;
      while (end > i + 1 && this.isBlank(end - 1)) end--;
      this.until = Math.max(this.until, end);
    }
  }

  /** The line that starts the function around another one, if it was not shown yet. */
  private head(i: number): number | null {
    for (; i > this.last; i--) if (this.isFunc(i)) return i;
    return null;
  }

  /** A line that is not wanted, but may be near one that is. */
  miss(i: number, column: number): void {
    if (i >= this.until) return;
    this.follow(i);
    this.line(i, "-", column);
  }

  /** After the last match. */
  end(): void {
    this.follow(Infinity);
  }

  /** Lines after a match, up to the next one. */
  private follow(to: number): void {
    while (this.next < Math.min(this.until, to) && this.lines.has(this.next)) this.line(this.next, "-");
  }

  private get groups(): boolean {
    const { o } = this;
    return o.before > 0 || o.after > 0 || o.funcBody;
  }

  /** What stands before a line when others were shown before it, but not the one right above. */
  private gap(i: number): void {
    const { o } = this;
    const first = this.last < 0;
    if (first && !this.shownBefore) return;
    if (first && o.breaks) this.write("\n");
    else if (this.groups && (first || i > this.last + 1)) this.write(`${this.paint("separator", "--")}\n`);
  }

  /** Something of a line follows. */
  private showing(i: number): void {
    if (this.last < 0 && this.o.heading) this.write(`${this.paint("filename", this.f.name)}\n`);
    this.last = i;
  }

  private isFunc(i: number): boolean {
    return this.f.startsFunction(this.lines.get(i));
  }

  private isBlank(i: number): boolean {
    return /^[ \t\r]*$/.test(this.lines.get(i));
  }

  private line(i: number, sign: Sign, column = 0): void {
    const { o } = this;
    this.next = i + 1;
    this.gap(i);
    const text = this.lines.get(i);
    const found = sign === ":" ? "matchSelected" : "matchContext";

    if (o.onlyMatching && !o.invert) {
      for (let at = 0; at < text.length; ) {
        const m = this.expr.next(text, at);
        if (!m || m.to === m.from) break;
        this.showing(i);
        this.write(`${this.lead(i, sign, m.from + 1)}${this.paint(found, text.slice(m.from, m.to))}\n`);
        at = m.to;
      }
      return;
    }
    this.showing(i);
    this.write(`${this.lead(i, sign, column)}${o.colors ? this.colored(text, sign) : text}\n`);
  }

  private lead(i: number, sign: Sign, column: number): BStr {
    const { o } = this;
    const sep = o.nul ? "\0" : this.paint("separator", sign);
    let s = "";
    if (o.names && !o.heading) s += this.paint("filename", this.f.name) + sep;
    if (o.lineNumbers) s += this.paint("lineNumber", `${i + 1}`) + sep;
    if (o.columns && column) s += this.paint("column", `${column}`) + sep;
    return s;
  }

  private colored(text: BStr, sign: Sign): BStr {
    const rest = sign === ":" ? "selected" : sign === "=" ? "function" : "context";
    let out = "";
    let at = 0;
    while (at < text.length) {
      const m = this.expr.next(text, at);
      if (!m || m.to === m.from) break;
      out += this.paint(rest, text.slice(at, m.from)) + this.paint(sign === ":" ? "matchSelected" : "matchContext", text.slice(m.from, m.to));
      at = m.to;
    }
    return out + this.paint(rest, text.slice(at));
  }

  private paint(slot: keyof GrepColors, s: BStr): BStr {
    const color = this.o.colors?.[slot];
    return color ? color + s + RESET : s;
  }
}
