import type { BStr } from "../util/bytes.js";
import { regexProblem, regexSource } from "../util/regex.js";
import { fatal } from "../util/errors.js";

/** One pattern to look for in lines. */

export type Syntax = "basic" | "extended" | "fixed" | "perl";

export interface PatternOptions {
  syntax: Syntax;
  ignoreCase: boolean;
  /** Only whole words count. */
  word: boolean;
  /** Characters may be several bytes. */
  utf8: boolean;
}

export interface Span {
  from: number;
  to: number;
}

const isWord = (s: BStr, i: number): boolean => /\w/.test(s[i] ?? "");

export class Pattern {
  /** Finds candidates in a whole text: every line that matches has one, unless it is null. */
  readonly scan: RegExp | null;
  private readonly start: RegExp;
  private readonly inside: RegExp;
  private readonly source: string;
  private readonly insideSource: string;
  /** What is found first might not be the longest that starts there, which is what POSIX asks for. */
  private readonly unsure: boolean;

  /** `origin`: how messages say where the pattern is from. */
  constructor(
    readonly text: BStr,
    origin: string,
    private readonly o: PatternOptions,
  ) {
    const rules = { extended: o.syntax === "extended", fixed: o.syntax === "fixed", perl: o.syntax === "perl", ignoreCase: o.ignoreCase, utf8: o.utf8 };
    if (o.syntax !== "perl" && text.includes("\0")) throw fatal("given pattern contains NULL byte (via -f <file>). This is only supported with -P under PCRE v2");
    const why = regexProblem(text, rules);
    if (why !== null) throw fatal(`${origin}'${text}': ${why}`, "INVALID_ARGUMENT");
    this.source = regexSource(text, rules);
    this.insideSource = regexSource(text, rules, true);
    this.start = new RegExp(this.source, "g");
    this.inside = this.source === this.insideSource ? this.start : new RegExp(this.insideSource, "g");
    this.scan = (rules.perl ? /\\[AGzZ]|\(\?<?!|[*+?}]\+/ : /\\[`']/).test(text) && !rules.fixed ? null : new RegExp(this.source, "g");
    this.unsure = !rules.fixed && !rules.perl && /\||[*+?}].*[*+?}]/.test(text);
  }

  /** The first match in a line at or after a place. */
  find(line: BStr, at = 0): Span | null {
    for (let from = at; ; ) {
      const m = this.search(line, from);
      if (!m || !this.o.word) return m;
      if (m.to > m.from && (m.from === at || !isWord(line, m.from - 1)) && !isWord(line, m.to)) return m;
      from = m.from + 1;
      if (from >= line.length) return null;
    }
  }

  private search(line: BStr, from: number): Span | null {
    // What was passed already is no context for the rest.
    const rest = from ? line.slice(from) : line;
    const re = from ? this.inside : this.start;
    re.lastIndex = 0;
    const m = re.exec(rest);
    if (!m) return null;
    const to = this.unsure ? this.longest(rest, m.index, m.index + m[0].length, from > 0) : m.index + m[0].length;
    return { from: from + m.index, to: from + to };
  }

  private longest(text: BStr, from: number, to: number, inside: boolean): number {
    while (to < text.length) {
      // Fewer characters may be left after the match than now.
      const re = new RegExp(`(?:${inside ? this.insideSource : this.source})(?![^]{${text.length - to}})`, "y");
      re.lastIndex = from;
      const m = re.exec(text);
      if (!m) break;
      to = from + m[0].length;
    }
    return to;
  }
}
