import type { BStr } from "../util/bytes.js";
import { fatal, GitError } from "../util/errors.js";
import { posixRegExp } from "../util/regex.js";
import type { FuncMatcher } from "./driver.js";
import { funcText } from "./hunks.js";

/** Which lines the -L options of log and blame speak of. */

/** Lines from `from` up to, but without, `to`; the first line is 0. */
export interface LineRange {
  readonly from: number;
  readonly to: number;
}

/** What stands before the ":" and the file name: "<start>,<end>" or ":<function>". Null when it is neither. */
export function splitLineArgument(arg: BStr): { spec: BStr; path: BStr } | null {
  const end = arg[0] === ":" || arg.startsWith("^:") ? functionEnd(arg) : rangeEnd(arg);
  return end === null || arg[end] !== ":" || end + 1 === arg.length ? null : { spec: arg.slice(0, end), path: arg.slice(end + 1) };
}

function functionEnd(s: BStr): number | null {
  const start = s.indexOf(":") + 1;
  let i = start;
  while (i < s.length && s[i] !== ":") i += s[i] === "\\" && i + 1 < s.length ? 2 : 1;
  return i === start || i >= s.length ? null : i;
}

const POINT = /[\t\n\v\f\r ]*[-+]?[0-9]+|\/(?:\\[^]|[^\\/])*\//y;
const NEAR = /[-+][0-9]+/y;

function match(re: RegExp, s: BStr, at: number): number | null {
  re.lastIndex = at;
  return re.test(s) ? re.lastIndex : null;
}

function rangeEnd(s: BStr): number {
  const first = s.startsWith("^/") ? 1 : 0;
  const i = match(POINT, s, first) ?? 0;
  return s[i] === "," ? (match(NEAR, s, i + 1) ?? match(POINT, s, i + 1) ?? i + 1) : i;
}

export class LineRangeReader {
  constructor(
    private readonly lines: readonly BStr[],
    private readonly func: FuncMatcher | null,
    private readonly utf8: boolean,
  ) {}

  /** `anchor`: the line where searches begin, counted from 1. Ends that go beyond the file are cut off, starts are left to the caller. */
  read(spec: BStr, anchor: number): LineRange | null {
    const top = spec[0] === "^";
    if (top) {
      anchor = 1;
      spec = spec.slice(1);
    }
    if (spec[0] === ":") {
      if (/^:?$/.test(spec.slice(1, 2))) return null;
      const end = functionEnd(spec);
      const range = this.functionRange(spec.slice(1, end ?? spec.length), anchor);
      return end === null ? range : null;
    }
    const count = this.lines.length;
    let start = 0;
    let at = match(POINT, spec, 0);
    if (at !== null) start = this.point(spec.slice(0, at), anchor);
    else at = 0;
    if (at === spec.length || spec.slice(at) === ",") return { from: Math.max(start, 1) - 1, to: Math.max(count, start) };
    if (spec[at] !== ",") return null;
    const rest = spec.slice(at + 1);
    let end = count;
    if (match(NEAR, rest, 0) === rest.length) {
      const n = Number(rest);
      if (n === 0) throw fatal("-L invalid empty range");
      end = n > 0 ? start + n - 1 : Math.max(start + n + 1, 1);
    } else if (match(POINT, rest, 0) === rest.length) end = this.point(rest, start + 1);
    else if (rest !== "") return null;
    start = Math.max(start, 1);
    const [from, to] = end < start ? [end, start] : [start, end];
    return { from: from - 1, to: Math.max(Math.min(to, count), from) };
  }

  private point(text: BStr, anchor: number): number {
    if (text[0] === "/") return this.search(text.slice(1, -1), anchor);
    const n = Number(text);
    if (n <= 0) throw fatal(`-L invalid line number: ${n || 0}`);
    return n;
  }

  private search(pattern: BStr, anchor: number): number {
    const where = `-L parameter '${pattern}' starting at line ${anchor}`;
    const re = this.compile(pattern, where);
    for (let i = anchor - 1; i < this.lines.length; i++) if (re.test(chomp(this.lines[i]!))) return i + 1;
    throw fatal(`${where}: No match`);
  }

  private functionRange(pattern: BStr, anchor: number): LineRange {
    const re = this.compile(pattern, `-L parameter '${pattern}'`);
    const { lines } = this;
    const starts = (i: number): boolean => funcText(lines[i]!, this.func) !== null;
    let from = anchor - 1;
    while (from < lines.length && !(re.test(chomp(lines[from]!)) && starts(from))) from++;
    if (from >= lines.length) throw fatal(`-L parameter '${pattern}' starting at line ${anchor}: no match`);
    let to = from + 1;
    while (to < lines.length && !starts(to)) to++;
    return { from, to };
  }

  private compile(pattern: BStr, where: string): RegExp {
    try {
      return posixRegExp(pattern, { utf8: this.utf8 });
    } catch (e) {
      if (e instanceof GitError) throw fatal(`${where}: Invalid regular expression`);
      throw e;
    }
  }
}

const chomp = (l: BStr): BStr => (l.endsWith("\n") ? l.slice(0, -1) : l);

/** Sorted, without empty ones, and those that touch joined. */
export function joinRanges(list: readonly LineRange[]): LineRange[] {
  const out: { from: number; to: number }[] = [];
  for (const { from, to } of [...list].sort((a, b) => a.from - b.from)) {
    if (from >= to) continue;
    const last = out[out.length - 1];
    if (last && from <= last.to) last.to = Math.max(last.to, to);
    else out.push({ from, to });
  }
  return out;
}
