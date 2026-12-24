import type { BStr } from "./bytes.js";
import { classSet, wordEdge, wordSet } from "./char-classes.js";
import { CharSet, charAt } from "./charset.js";

/** Perl's regular expressions, translated to JavaScript ones for byte strings. */

export interface PerlOptions {
  /** Characters may be several bytes. */
  utf8: boolean;
  fold: boolean;
  /** The text goes on from something else, so that nothing is at its beginning. */
  inside: boolean;
  bad(why: string): Error;
}

/** What `(?ix)` switches; the others make no difference within a line. */
interface Modes {
  fold: boolean;
  /** Blanks and comments mean nothing. */
  loose: boolean;
}

const ESCAPES: Record<string, number> = { a: 7, e: 27, f: 12, n: 10, r: 13, t: 9 };
const VERTICAL = new CharSet([[10, 13], [0x85, 0x85], [0x2028, 0x2029]]);
const BLANK = CharSet.of("\t \u00a0\u1680\u180e\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u202f\u205f\u3000");
const NEWLINE = CharSet.of("\n");

export function perlSource(p: BStr, o: PerlOptions): string {
  return new Translator(p, o).run();
}

class Translator {
  private i = 0;
  private groups = 0;
  private readonly names = new Map<BStr, number>();
  /** The highest number of a group that something refers to. */
  private wanted = 0;

  constructor(
    private readonly p: BStr,
    private readonly o: PerlOptions,
  ) {}

  run(): string {
    const { p } = this;
    // Requests to the engine, such as "(*UTF)", have nobody to read them here.
    this.i = /^(?:\(\*[A-Z0-9_]+(?:=\d+)?\))*/.exec(p)![0].length;
    const out = this.branches({ fold: this.o.fold, loose: false });
    if (this.i < p.length) throw this.o.bad("unmatched closing parenthesis");
    if (this.wanted > this.groups) throw this.o.bad("reference to non-existent subpattern");
    return out;
  }

  private takes(s: string): boolean {
    if (!this.p.startsWith(s, this.i)) return false;
    this.i += s.length;
    return true;
  }
  private until(end: string, why: string): string {
    const at = this.p.indexOf(end, this.i);
    if (at < 0) throw this.o.bad(why);
    const s = this.p.slice(this.i, at);
    this.i = at + end.length;
    return s;
  }

  private name(end: string): BStr {
    if (this.i >= this.p.length) throw this.o.bad("subpattern name expected");
    if (/[0-9]/.test(this.p[this.i]!)) throw this.o.bad("subpattern name must start with a non-digit");
    return this.until(end, "syntax error in subpattern name (missing terminator?)");
  }

  private last(): number | undefined {
    return this.o.utf8 ? undefined : 0xff;
  }
  private show(set: CharSet, m: Modes): string {
    return (m.fold ? set.folded(this.o.utf8) : set).source(this.o.utf8);
  }
  /** All others, but never a line end: that keeps searches from running through whole files. */
  private readonly except = (set: CharSet): CharSet => set.plus(NEWLINE).except(this.last());

  /** Up to the parenthesis that ends the group, or the end. */
  private branches(modes: Modes): string {
    const m = { ...modes };
    let out = "";
    while (this.i < this.p.length && this.p[this.i] !== ")") {
      if (this.takes("|")) out += "|";
      else out += this.piece(m);
    }
    return out;
  }

  private piece(m: Modes): string {
    const { p } = this;
    const c = p[this.i]!;
    if (m.loose && /[ \t\n\r\f\v]/.test(c)) return this.i++, "";
    if (m.loose && c === "#") {
      const nl = p.indexOf("\n", this.i);
      this.i = nl < 0 ? p.length : nl + 1;
      return "";
    }
    if (this.takes("^")) return this.o.inside ? "[]" : "(?<![^\\n])";
    if (this.takes("$")) return "(?![^\\n])";
    if (/[*+?]/.test(c)) throw this.o.bad("quantifier does not follow a repeatable item");
    let atom: string;
    if (this.takes("(")) {
      const g = this.group(m);
      if (g === null) return "";
      atom = g;
    } else if (this.takes("[")) atom = this.show(this.bracket(m), m);
    else if (this.takes("\\")) {
      if (p[this.i] === "Q") {
        const end = p.indexOf("\\E", ++this.i);
        const text = p.slice(this.i, end < 0 ? p.length : end);
        this.i = end < 0 ? p.length : end + 2;
        return this.text(text, m);
      }
      const e = this.escape(m);
      if (e.empty) return e.source;
      atom = e.source;
    } else if (this.takes(".")) atom = this.except(NEWLINE).source(this.o.utf8);
    else atom = this.character(m);
    return this.repeated(atom);
  }

  private character(m: Modes): string {
    const c = charAt(this.p, this.i, this.o.utf8);
    this.i += c.size;
    return this.show(new CharSet([[c.code, c.code]]), m);
  }
  private text(text: BStr, m: Modes): string {
    let out = "";
    for (let i = 0; i < text.length; ) {
      const c = charAt(text, i, this.o.utf8);
      out += this.show(new CharSet([[c.code, c.code]]), m);
      i += c.size;
    }
    return out;
  }

  private repeated(atom: string): string {
    const q = /^(?:[*+?]|\{\d+(?:,\d*)?\}|\{,\d+\})/.exec(this.p.slice(this.i))?.[0];
    if (q === undefined) return atom;
    this.i += q.length;
    const times = q.startsWith("{,") ? `{0${q.slice(1)}` : q;
    if (this.takes("+")) return this.atomic(atom + times);
    return atom + times + (this.takes("?") ? "?" : "");
  }
  /** Once it matched, nothing of it is given back. */
  private atomic(source: string): string {
    const name = `a${this.i}`;
    return `(?=(?<${name}>${source}))\\k<${name}>`;
  }

  /** After "(". Null when it only switches modes. */
  private group(m: Modes): string | null {
    const { p } = this;
    const end = (lead: string): string => {
      const out = `${lead}${this.branches(m)})`;
      if (!this.takes(")")) throw this.o.bad("missing closing parenthesis");
      return out;
    };
    const capture = (name: BStr | null): string => {
      const n = ++this.groups;
      if (name !== null) this.names.set(name, n);
      return end(`(?<g${n}>`);
    };
    if (!this.takes("?")) return capture(null);
    if (this.takes("#")) return this.until(")", "missing ) after (?# comment"), null;
    for (const same of [":", "=", "!", "<=", "<!"]) if (this.takes(same)) return end(`(?${same}`);
    if (this.takes("|")) return end("(?:");
    if (this.takes(">")) return this.atomic(end("(?:"));
    if (this.takes("P<") || this.takes("<")) return capture(this.name(">"));
    if (this.takes("'")) return capture(this.name("'"));
    if (this.takes("P=")) return this.reference(this.until(")", "missing closing parenthesis"));
    const flags = /^(\^?[imsxnJU]*)(?:-([imsxnJU]*))?([:)])/.exec(p.slice(this.i));
    if (!flags) throw this.o.bad("unrecognized character after (? or (?-");
    this.i += flags[0].length;
    const own = { ...m };
    if (flags[1]!.startsWith("^")) own.fold = own.loose = false;
    for (const [letters, on] of [[flags[1]!, true], [flags[2] ?? "", false]] as const) {
      if (letters.includes("i")) own.fold = on;
      if (letters.includes("x")) own.loose = on;
    }
    if (flags[3] === ")") {
      Object.assign(m, own);
      return null;
    }
    const out = `(?:${this.branches(own)})`;
    if (!this.takes(")")) throw this.o.bad("missing closing parenthesis");
    return out;
  }

  /** What a group matched, by name or by number; numbers with a sign count from here. */
  private reference(name: BStr): string {
    const n = name.startsWith("-") ? this.groups + 1 + Number(name) : name.startsWith("+") ? this.groups + Number(name) : /^\d+$/.test(name) ? Number(name) : this.names.get(name);
    if (n === undefined || !(n > 0)) throw this.o.bad("reference to non-existent subpattern");
    this.wanted = Math.max(this.wanted, n);
    return `\\k<g${n}>`;
  }

  private hex(): number {
    if (this.takes("{")) return parseInt(this.until("}", "missing terminating } or invalid hex digits"), 16);
    const h = /^[0-9a-fA-F]{0,2}/.exec(this.p.slice(this.i))![0];
    this.i += h.length;
    return h === "" ? 0 : parseInt(h, 16);
  }

  /** The set after "\" for one of the letters that stand for many characters, or null. */
  private many(c: string): CharSet | null {
    const { utf8 } = this.o;
    const lower = c.toLowerCase();
    let set: CharSet;
    if (lower === "d") set = classSet("digit", false)!;
    else if (lower === "w") set = wordSet(utf8);
    else if (lower === "s") set = classSet("space", utf8)!;
    else if (lower === "h") set = BLANK;
    else if (lower === "v") set = VERTICAL;
    else if (lower === "p") {
      const name = this.takes("{") ? this.until("}", "malformed \\P or \\p sequence") : this.p[this.i++] ?? "";
      const not = name.startsWith("^");
      const inner = (not ? name.slice(1) : name).replace(/^L&$/, "LC").replace(/ /g, "_");
      set = this.property(inner);
      if (not) set = set.except();
    } else return null;
    return c === lower ? set : this.except(set);
  }
  private property(name: string): CharSet {
    if (name === "Any") return new CharSet([]).except();
    for (const text of [`\\p{${name}}`, `\\p{Script=${name}}`]) {
      try {
        return CharSet.matching(text, this.last());
      } catch {
        // Perhaps the other way to write it.
      }
    }
    throw this.o.bad("unknown property after \\P or \\p");
  }

  private escape(m: Modes): { source: string; empty?: boolean } {
    const { p } = this;
    const c = p[this.i++];
    if (c === undefined) throw this.o.bad("\\ at end of pattern");
    if (c === "b" || c === "B") return { source: wordEdge(c, this.o.utf8), empty: true };
    if (c === "A" || c === "G") return { source: this.o.inside ? "[]" : "(?<![^])", empty: true };
    if (c === "z") return { source: "(?![^])", empty: true };
    if (c === "Z") return { source: "(?!\\n?[^])", empty: true };
    if (c === "E") return { source: "", empty: true };
    if (c === "R") return { source: `(?:\\r\\n|${VERTICAL.source(this.o.utf8)})` };
    if (c === "N") return { source: this.except(NEWLINE).source(this.o.utf8) };
    if (c === "k") {
      const close = { "{": "}", "<": ">", "'": "'" }[p[this.i++] ?? ""];
      if (close === undefined) throw this.o.bad("\\k is not followed by a braced, angle-bracketed, or quoted name");
      return { source: this.reference(this.until(close, "missing terminator")) };
    }
    if (c === "g") {
      if (this.takes("{")) return { source: this.reference(this.until("}", "missing terminator")) };
      const n = /^[+-]?\d+/.exec(p.slice(this.i))?.[0];
      if (n === undefined) throw this.o.bad("a numbered reference must not be zero");
      this.i += n.length;
      return { source: this.reference(n) };
    }
    if (/[1-9]/.test(c)) {
      const n = /^\d*/.exec(p.slice(this.i))![0];
      if (n === "" || Number(c + n) <= this.groups) {
        this.i += n.length;
        return { source: this.reference(c + n) };
      }
    }
    const set = this.many(c);
    if (set) return { source: this.show(set, m) };
    const code = this.code(c);
    return { source: this.show(new CharSet([[code, code]]), m) };
  }

  /** The one character that an escape stands for; its letter is taken already. */
  private code(c: string): number {
    const { p } = this;
    if (c === "x") return this.hex();
    if (c === "o" && this.takes("{")) return parseInt(this.until("}", "missing terminating } or invalid octal digits"), 8);
    if (c === "c") return p.charCodeAt(this.i++) ^ 0x40;
    if (/[0-7]/.test(c)) {
      const more = /^[0-7]{0,2}/.exec(p.slice(this.i))![0];
      this.i += more.length;
      return parseInt(c + more, 8);
    }
    const known = ESCAPES[c];
    if (known !== undefined) return known;
    if (/[A-Za-z0-9]/.test(c)) throw this.o.bad("unrecognized character follows \\");
    const own = charAt(p, this.i - 1, this.o.utf8);
    this.i += own.size - 1;
    return own.code;
  }

  /** After "[". */
  private bracket(m: Modes): CharSet {
    const { p, o } = this;
    const not = this.takes("^");
    const sets: CharSet[] = [];
    const missing = "missing terminating ] for character class";
    const member = (): number | null => {
      if (this.i >= p.length) throw o.bad(missing);
      const named = /^\[:(\^?)(\w+):\]/.exec(p.slice(this.i));
      if (named) {
        this.i += named[0].length;
        const set = named[2] === "word" ? wordSet(o.utf8) : classSet(named[2]!, o.utf8);
        if (!set) throw o.bad("unknown POSIX class name");
        sets.push(named[1] ? this.except(set) : set);
        return null;
      }
      if (this.takes("\\")) {
        const c = p[this.i++];
        if (c === undefined) throw o.bad("\\ at end of pattern");
        if (c === "b") return 8;
        if (c === "E") return null;
        const set = this.many(c);
        if (set) sets.push(set);
        return set ? null : this.code(c);
      }
      const c = charAt(p, this.i, o.utf8);
      this.i += c.size;
      return c.code;
    };
    for (let first = true; first || p[this.i] !== "]"; first = false) {
      const from = member();
      if (from === null) continue;
      let to = from;
      if (p[this.i] === "-" && p[this.i + 1] !== "]" && this.i + 1 < p.length) {
        this.i++;
        const end = member();
        if (end === null) sets.push(CharSet.of("-"));
        else to = end;
        if (to < from) throw o.bad("range out of order in character class");
      }
      sets.push(new CharSet([[from, to]]));
    }
    this.i++;
    let set = new CharSet([]).plus(...sets);
    if (m.fold) set = set.folded(o.utf8);
    return not ? this.except(set) : set;
  }
}
