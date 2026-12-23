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

/** One bracket expression starting at `i`; returns the translation and the index after it. */
function bracket(p: BStr, i: number): { out: string; next: number } {
  let j = i + 1;
  let neg = false;
  if (p[j] === "^") {
    neg = true;
    j++;
  }
  let body = "";
  let first = true;
  for (; ; first = false) {
    const c = p[j];
    if (c === undefined) throw bad(p, "Unmatched [, [^, [:, [., or [=");
    if (c === "]" && !first) break;
    if (c === "[" && (p[j + 1] === ":" || p[j + 1] === "." || p[j + 1] === "=")) {
      const kind = p[j + 1]!;
      const end = p.indexOf(kind + "]", j + 2);
      if (end < 0) throw bad(p, "Unmatched [, [^, [:, [., or [=");
      const name = p.slice(j + 2, end);
      if (kind === ":") {
        const set = CLASSES[name];
        if (set === undefined) throw bad(p, "Invalid character class name");
        body += set;
      } else body += name.replace(/[\\\]^-]/g, "\\$&");
      j = end + 2;
      continue;
    }
    if (c === "\\" || c === "^" || c === "[") body += "\\" + c;
    else if (c === "]") body += "\\]";
    else body += c;
    j++;
  }
  // Bracket expressions that negate never cross a line.
  return { out: neg ? `[^${body}\\n]` : body === "" ? "(?!)" : `[${body}]`, next: j + 1 };
}

/** JavaScript source for a POSIX pattern. With `lines`, "^" and "$" match around newlines; the "m" flag would also stop at carriage returns. */
export function translateRegex(p: BStr, extended: boolean, lines = false): string {
  const start = lines ? "(?<![^\\n])" : "^";
  const end = lines ? "(?![^\\n])" : "$";
  let out = "";
  let depth = 0;
  /** Whether something came before that a repeat operator can apply to. */
  let atom = false;
  let repeated = false;
  for (let i = 0; i < p.length; ) {
    const c = p[i]!;
    if (c === "[" || c === "\\") repeated = false;
    if (c === "[") {
      const b = bracket(p, i);
      out += b.out;
      i = b.next;
      atom = true;
      continue;
    }
    if (c === "\\") {
      const d = p[i + 1];
      if (d === undefined) throw bad(p, "Trailing backslash");
      i += 2;
      if (!extended && "(){}|+?".includes(d)) {
        if (d === "(") {
          out += "(";
          depth++;
          atom = false;
        } else if (d === ")") {
          if (!depth) throw bad(p, "Unmatched ) or \\)");
          out += ")";
          depth--;
          atom = true;
        } else if (d === "{") {
          const end = p.indexOf("\\}", i);
          if (end < 0) throw bad(p, "Unmatched \\{");
          out += interval(p, p.slice(i, end));
          i = end + 2;
        } else if (d === "|") {
          out += "|";
          atom = false;
        } else if (d === "}") out += "\\}";
        else out += atom ? d : "\\" + d;
        continue;
      }
      if (/[1-9]/.test(d)) out += "\\" + d + "(?:)";
      else if (d === "<") out += "\\b(?=\\w)";
      else if (d === ">") out += "\\b(?<=\\w)";
      else if (d === "`") out += "(?<![\\s\\S])";
      else if (d === "'") out += "(?![\\s\\S])";
      else if ("bBwWsS".includes(d)) out += "\\" + d;
      else out += /[A-Za-z0-9_]/.test(d) ? d : "\\" + d;
      atom = !"bB<>`'".includes(d);
      continue;
    }
    i++;
    if (extended) {
      if (c === "(") {
        out += "(";
        depth++;
        atom = false;
        continue;
      }
      if (c === ")") {
        if (depth) {
          out += /[(|]$/.test(out) && !out.endsWith("\\(") ? "(?:))" : ")";
          depth--;
        } else out += "\\)";
        atom = true;
        continue;
      }
      if (c === "|") {
        out += "|";
        atom = false;
        continue;
      }
      if (c === "*" || c === "+" || c === "?") {
        if (!atom) {
          // A repeat with nothing before it is taken literally or ignored by the C library.
          if (c === "*" && out === "") out += "";
          continue;
        }
        // "a+?" and friends mean "a*"; JavaScript would read them as lazy.
        if (repeated && /[*+?]$/.test(out)) out = out.slice(0, -1) + (out.endsWith(c) ? c : "*");
        else if (repeated) out += "";
        else out += c;
        repeated = true;
        continue;
      }
      repeated = false;
      if (c === "{") {
        const m = /^(\d*)(,?)(\d*)\}/.exec(p.slice(i));
        if (m && (m[1] || m[3]) && atom) {
          out += interval(p, m[0].slice(0, -1));
          i += m[0].length;
        } else if (/^\d/.test(p.slice(i))) throw bad(p, "Invalid preceding regular expression");
        else {
          out += "\\{";
          atom = true;
        }
        continue;
      }
      if (c === "^" || c === "$") {
        out += c === "^" ? start : end;
        atom = false;
        continue;
      }
    } else {
      if (c === "*") {
        out += atom ? "*" : "\\*";
        atom = true;
        continue;
      }
      if (c === "^") {
        const lead = out === "" || /(\(|\|)$/.test(out);
        out += lead ? start : "\\^";
        atom = !lead;
        continue;
      }
      if (c === "$") {
        const last = i === p.length || p.startsWith("\\)", i) || p.startsWith("\\|", i);
        out += last ? end : "\\$";
        atom = !last;
        continue;
      }
    }
    if (c === ".") out += "[^\\n]";
    else if (/[(){}|+?\]/^$*]/.test(c)) out += "\\" + c;
    else if (c === "\n") out += "\\n";
    else out += c;
    atom = true;
  }
  if (depth) throw bad(p, "Unmatched ( or \\(");
  return out;
}
function interval(p: BStr, s: string): string {
  const m = /^(\d*)(?:(,)(\d*))?$/.exec(s);
  if (!m || (m[1] === "" && m[2] === undefined)) throw bad(p, "Invalid content of \\{\\}");
  const lo = Number(m[1] || 0);
  const hi = m[2] === undefined ? lo : m[3] === "" ? Infinity : Number(m[3]);
  if (lo > hi || lo > 32767) throw bad(p, "Invalid content of \\{\\}");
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
