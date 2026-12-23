import type { BStr } from "./bytes.js";
import { GitError } from "./errors.js";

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
}

const CLASSES: Record<string, string> = {
  alpha: "a-zA-Z",
  digit: "0-9",
  alnum: "a-zA-Z0-9",
  upper: "A-Z",
  lower: "a-z",
  space: " \\t\\n\\r\\f\\v",
  blank: " \\t",
  punct: "!-\\/:-@\\[-`{-~",
  print: " -~",
  graph: "!-~",
  cntrl: "\\x00-\\x1f\\x7f",
  xdigit: "0-9A-Fa-f",
};

class PatternError extends GitError {
  constructor(p: BStr, readonly why: string) {
    super("INVALID_ARGUMENT", `command line, '${p}': ${why}`);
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

/** One bracket expression starting at `i`; returns the translation and the index after it. */
function bracket(p: BStr, i: number): { out: string; next: number } {
  let j = i + 1;
  const neg = p[j] === "^";
  if (neg) j++;
  if (p[j] === undefined) throw bad(p, "Invalid regular expression");
  let body = "";
  /** One member: a character, or null after adding a class. */
  const member = (inRange: boolean): string | null => {
    const c = p[j++];
    if (c === undefined) throw bad(p, UNCLOSED);
    const kind = p[j];
    if (c !== "[" || (kind !== ":" && kind !== "." && kind !== "=")) return c;
    const end = p.indexOf(kind + "]", j + 1);
    if (end < 0) throw bad(p, UNCLOSED);
    const name = p.slice(j + 1, end);
    j = end + 2;
    if (kind === ":") {
      if (inRange) throw bad(p, "Invalid range end");
      const set = CLASSES[name];
      if (set === undefined) throw bad(p, "Invalid character class name");
      body += set;
      return null;
    }
    if (name.length !== 1) throw bad(p, "Invalid collation character");
    return name;
  };
  for (let first = true; first || p[j] !== "]"; first = false) {
    const from = member(false);
    if (from === null) continue;
    body += inSet(from);
    if (p[j] !== "-" || p[j + 1] === "]" || p[j + 1] === undefined) continue;
    j++;
    const to = member(true)!;
    if (to < from) throw bad(p, "Invalid range end");
    body += "-" + inSet(to);
  }
  // Bracket expressions that negate never cross a line.
  return { out: neg ? `[^${body}\\n]` : `[${body}]`, next: j + 1 };
}
const inSet = (c: string): string => (/[\\\]^[-]/.test(c) ? "\\" + c : c);

const NO_ATOM = "Invalid preceding regular expression";

/** JavaScript source for a POSIX pattern. With `lines`, "^" and "$" match around newlines; the "m" flag would also stop at carriage returns. */
export function translateRegex(p: BStr, extended: boolean, lines = false): string {
  const start = lines ? "(?<![^\\n])" : "^";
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
      const b = bracket(p, i);
      add(b.out);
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
      } else if (d === "<") assertion("\\b(?=\\w)");
      else if (d === ">") assertion("\\b(?<=\\w)");
      else if (d === "`") assertion("(?<![\\s\\S])");
      else if (d === "'") assertion("(?![\\s\\S])");
      else if (d === "b" || d === "B") assertion("\\" + d);
      else if ("wWsS".includes(d)) add("\\" + d);
      else add(/[A-Za-z0-9_]/.test(d) ? d : "\\" + d);
      continue;
    }
    i++;
    if (extended) {
      if (c === "(") begin();
      else if (c === ")" && open.length) finish();
      else if (c === "|") branch();
      else if (c === "*" || c === "+" || c === "?") repeat(c);
      else if (c === "{") i = braces(i, "}");
      else if (c === "^") assertion(start);
      else if (c === "$") assertion(end);
      else add(plain(c));
      continue;
    }
    if (c === "*" && atom >= 0) {
      if (repeated) throw bad(p, NO_ATOM);
      repeat(c);
    }
    else if (c === "^" && out.length === fresh) assertion(start);
    else if (c === "$" && (i === p.length || p.startsWith("\\)", i) || p.startsWith("\\|", i))) assertion(end);
    else add(plain(c));
  }
  if (open.length) throw bad(p, "Unmatched ( or \\(");
  return out;
}

/** One character that stands for itself, or ".". */
function plain(c: string): string {
  if (c === ".") return "[^\\n]";
  if (c === "\n") return "\\n";
  return /[(){}|+?\]/^$*]/.test(c) ? "\\" + c : c;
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

/** Works on byte strings: one character is one byte unless the pattern is handled as text. */
export function posixRegExp(p: BStr, o: RegexOptions = {}): RegExp {
  const lines = o.multiline !== false;
  const src = o.fixed ? escapeRegex(p) : o.perl ? p : translateRegex(p, !!o.extended, lines);
  const flags = (o.ignoreCase ? "i" : "") + (lines && o.perl ? "m" : "") + (o.global ? "g" : "");
  try {
    return new RegExp(src, flags);
  } catch (e) {
    throw bad(p, (e as Error).message);
  }
}
