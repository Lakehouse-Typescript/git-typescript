import type { BStr } from "./bytes.js";
import { classSet, wordEdge, wordSet } from "./char-classes.js";
import { CharSet, charAt } from "./charset.js";
import { GitError } from "./errors.js";
import { perlSource } from "./perl-regex.js";

/** POSIX regular expressions, translated to JavaScript ones. */

export interface RegexOptions {
  extended?: boolean;
  ignoreCase?: boolean;
  /** Treat the pattern as plain text. */
  fixed?: boolean;
  perl?: boolean;
  /** `^` and `$` match at line ends, and `.` stops there. On by default. */
  multiline?: boolean;
  global?: boolean;
  /** A character may be several bytes, see `usesUtf8`. */
  utf8?: boolean;
  /** Where the pattern is from, for complaints. */
  from?: string;
}

/** Whether the user's locale has characters of more than one byte. */
export function usesUtf8(env: Readonly<Record<string, BStr | undefined>>): boolean {
  return /\.utf-?8(?:@|$)/i.test(env["LC_ALL"] || env["LC_CTYPE"] || env["LANG"] || "");
}

class PatternError extends GitError {
  constructor(p: BStr, readonly why: string, from = "command line") {
    super("INVALID_ARGUMENT", `${from}, '${p}': ${why}`);
  }
}
const bad = (p: BStr, why: string): Error => new PatternError(p, why);

/** What is wrong with a pattern, or null. */
export function regexProblem(p: BStr, o: RegexOptions = {}): string | null {
  try {
    posixRegExp(p, o);
    return null;
  } catch (e) {
    if (e instanceof PatternError) return e.why;
    throw e;
  }
}

const UNCLOSED = "Unmatched [, [^, [:, [., or [=";

/** One bracket expression starting at `i`, and the index after it. */
function bracket(p: BStr, i: number, utf8: boolean, fold: boolean): { set: CharSet; next: number } {
  let j = i + 1;
  const neg = p[j] === "^";
  if (neg) j++;
  if (p[j] === undefined) throw bad(p, "Invalid regular expression");
  const sets: CharSet[] = [];
  /** One member: a character, or null after adding a class. */
  const member = (inRange: boolean): number | null => {
    if (j >= p.length) throw bad(p, UNCLOSED);
    const c = charAt(p, j, utf8);
    j += c.size;
    const kind = p[j];
    if (p[j - 1] !== "[" || (kind !== ":" && kind !== "." && kind !== "=")) return c.code;
    const end = p.indexOf(kind + "]", j + 1);
    if (end < 0) throw bad(p, UNCLOSED);
    const name = p.slice(j + 1, end);
    j = end + 2;
    if (kind === ":") {
      if (inRange) throw bad(p, "Invalid range end");
      const set = classSet(fold && (name === "upper" || name === "lower") ? "alpha" : name, utf8);
      if (set === undefined) throw bad(p, "Invalid character class name");
      sets.push(set);
      return null;
    }
    const only = charAt(name + " ", 0, utf8);
    if (name.length !== only.size) throw bad(p, "Invalid collation character");
    return only.code;
  };
  for (let first = true; first || p[j] !== "]"; first = false) {
    const from = member(false);
    if (from === null) continue;
    let to = from;
    if (p[j] === "-" && p[j + 1] !== "]" && p[j + 1] !== undefined) {
      j++;
      to = member(true)!;
      if (to < from) throw bad(p, "Invalid range end");
    }
    sets.push(new CharSet([[from, to]]));
  }
  let set = new CharSet([]).plus(...sets);
  if (fold) set = set.folded(utf8);
  // Bracket expressions that negate never cross a line.
  if (neg) set = set.plus(NEWLINE).except(utf8 ? undefined : 0xff);
  return { set, next: j + 1 };
}
const NEWLINE = CharSet.of("\n");

const NO_ATOM = "Invalid preceding regular expression";

interface Translation {
  extended: boolean;
  /** "^" and "$" match around newlines; the "m" flag would also stop at carriage returns. */
  lines: boolean;
  utf8: boolean;
  fold: boolean;
  /** The text goes on from something else, so that nothing is at its beginning. */
  inside?: boolean;
}

/** JavaScript source for a POSIX pattern. */
function translate(p: BStr, { extended, lines, utf8, fold, inside }: Translation): string {
  const start = inside ? "[]" : lines ? "(?<![^\\n])" : "^";
  const end = lines ? "(?![^\\n])" : "$";
  let out = "";
  /** Groups that are open, by number, and how many there are at all. */
  const open: number[] = [];
  let groups = 0;
  /** Where in `out` the thing starts that a repeat operator applies to, or -1. */
  let atom = -1;
  let repeated = false;
  /** Where the groups in `open` start in `out`. */
  const starts: number[] = [];
  /** Length of `out` where the pattern or a branch of it starts. */
  let fresh = 0;
  const add = (s: string): void => {
    atom = out.length;
    repeated = false;
    out += s;
  };
  const assertion = (s: string): void => {
    out += s;
    atom = -1;
    repeated = false;
  };
  const begin = (): void => {
    open.push(++groups);
    starts.push(out.length);
    assertion("(");
    fresh = out.length;
  };
  const branch = (): void => {
    assertion("|");
    fresh = out.length;
  };
  const finish = (): void => {
    const at = starts.pop();
    if (at === undefined) throw bad(p, "Unmatched ( or \\(");
    open.pop();
    out += ")";
    atom = at;
    repeated = false;
  };
  const repeat = (op: string): void => {
    if (atom < 0) throw bad(p, NO_ATOM);
    // A second repeat would mean something else in JavaScript.
    if (repeated) out = `${out.slice(0, atom)}(?:${out.slice(atom)})`;
    out += op;
    repeated = true;
  };
  const braces = (i: number, close: string): number => {
    if (atom < 0 || (repeated && !extended)) throw bad(p, NO_ATOM);
    const at = p.indexOf(close, i);
    if (at < 0) throw bad(p, "Unmatched \\{");
    repeat(interval(p, p.slice(i, at)));
    return at + close.length;
  };
  for (let i = 0; i < p.length; ) {
    const c = p[i]!;
    if (c === "[") {
      const b = bracket(p, i, utf8, fold);
      add(b.set.source(utf8));
      i = b.next;
      continue;
    }
    if (c === "\\") {
      const d = p[i + 1];
      if (d === undefined) throw bad(p, "Trailing backslash");
      i += 2;
      if (!extended && d === "(") begin();
      else if (!extended && d === ")") finish();
      else if (!extended && d === "{") i = braces(i, "\\}");
      else if (!extended && d === "|") branch();
      else if (!extended && (d === "+" || d === "?") && atom >= 0) repeat(d);
      else if (/[1-9]/.test(d)) {
        const n = Number(d);
        if (n > groups || open.includes(n)) throw bad(p, "Invalid back reference");
        add(`(?:\\${d})`);
      } else if ("<>bB".includes(d)) assertion(wordEdge(d, utf8));
      else if (d === "`") assertion(inside ? "[]" : "(?<![\\s\\S])");
      else if (d === "'") assertion("(?![\\s\\S])");
      else if ("wWsS".includes(d)) add(escapedSet(d, utf8).source(utf8));
      else {
        const c = charAt(p, i - 1, utf8);
        i += c.size - 1;
        add(one(c.code, utf8, fold));
      }
      continue;
    }
    const at = charAt(p, i, utf8);
    const itself = (): void => add(c === "." ? anyChar(utf8) : one(at.code, utf8, fold));
    i += at.size;
    if (extended) {
      if (c === "(") begin();
      else if (c === ")" && open.length) finish();
      else if (c === "|") branch();
      else if (c === "*" || c === "+" || c === "?") repeat(c);
      else if (c === "{") i = braces(i, "}");
      else if (c === "^") assertion(start);
      else if (c === "$") assertion(end);
      else itself();
      continue;
    }
    if (c === "*" && atom >= 0) {
      if (repeated) throw bad(p, NO_ATOM);
      repeat(c);
    }
    else if (c === "^" && out.length === fresh) assertion(start);
    else if (c === "$" && (i === p.length || p.startsWith("\\)", i) || p.startsWith("\\|", i))) assertion(end);
    else itself();
  }
  if (open.length) throw bad(p, "Unmatched ( or \\(");
  return out;
}

const one = (code: number, utf8: boolean, fold: boolean): string => {
  const set = new CharSet([[code, code]]);
  return (fold ? set.folded(utf8) : set).source(utf8);
};
/** NUL is the only other character that "." does not take. */
const ANY = [false, true].map((utf8) => CharSet.of("\0\n").except(utf8 ? undefined : 0xff).source(utf8));
const anyChar = (utf8: boolean): string => ANY[+utf8]!;

function escapedSet(letter: string, utf8: boolean): CharSet {
  const set = letter.toLowerCase() === "w" ? wordSet(utf8) : classSet("space", utf8)!;
  return letter === "W" || letter === "S" ? set.plus(NEWLINE).except(utf8 ? undefined : 0xff) : set;
}

function interval(p: BStr, s: string): string {
  const m = /^(\d*)(?:(,)(\d*))?$/.exec(s);
  if (!m || (m[1] === "" && m[2] === undefined)) throw bad(p, "Invalid content of \\{\\}");
  const lo = Number(m[1] || 0);
  const hi = m[2] === undefined ? lo : m[3] === "" ? Infinity : Number(m[3]);
  if (lo > hi) throw bad(p, "Invalid content of \\{\\}");
  if (lo > 32767 || (hi !== Infinity && hi > 32767)) throw bad(p, "Regular expression too big");
  return m[2] === undefined ? `{${lo}}` : `{${lo},${hi === Infinity ? "" : hi}}`;
}

export function escapeRegex(s: string): string {
  return s.replace(/[\\^$.*+?()[\]{}|/-]/g, "\\$&");
}

/** JavaScript source for a pattern that is looked for in byte strings. `inside`: "^" has nothing to match. */
export function regexSource(p: BStr, o: RegexOptions, inside = false): string {
  const utf8 = o.utf8 ?? false;
  const fold = o.ignoreCase ?? false;
  if (o.perl) return perlSource(p, { utf8, fold, inside, bad: (why) => bad(p, why) });
  if (!o.fixed) return translate(p, { extended: !!o.extended, lines: o.multiline !== false, utf8, fold, inside });
  if (!fold) return escapeRegex(p);
  let out = "";
  for (let i = 0; i < p.length; ) {
    const c = charAt(p, i, utf8);
    out += one(c.code, utf8, true);
    i += c.size;
  }
  return out;
}

/** Works on byte strings. */
export function posixRegExp(p: BStr, o: RegexOptions = {}): RegExp {
  try {
    return new RegExp(regexSource(p, o), o.global ? "g" : "");
  } catch (e) {
    throw new PatternError(p, e instanceof PatternError ? e.why : (e as Error).message.replace(/^Invalid regular expression: \/[^]*\/\w*: /, ""), o.from);
  }
}
