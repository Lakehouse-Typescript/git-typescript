import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import type { Pattern, Span } from "./pattern.js";

/** Patterns combined with --and, --or, --not and parentheses. */

/** Whatever stands side by side is alternatives, so --or needs no token. */
export type Token = Pattern | "and" | "not" | "(" | ")";

type Node =
  | { kind: "pattern"; pattern: Pattern }
  | { kind: "not"; of: Node }
  | { kind: "and" | "or"; left: Node; right: Node };

/** Where patterns matched that speak for a line, and those that speak against it. */
interface Columns {
  hit: number;
  miss: number;
}

const least = (a: number, b: number): number => (a < 0 ? b : b < 0 ? a : Math.min(a, b));

export class Expression {
  readonly patterns: readonly Pattern[];
  private readonly root: Node;
  /** Nothing but patterns, so the text may be searched as a whole. */
  readonly isPlain: boolean;
  /** What --all-match wants to see in each file. */
  private readonly parts: readonly Node[];

  constructor(tokens: readonly Token[], private readonly o: { allMatch: boolean; columns: boolean }) {
    this.patterns = tokens.filter((t): t is Pattern => typeof t !== "string");
    this.root = new Parser(tokens).run();
    this.isPlain = !o.allMatch && tokens.every((t) => typeof t !== "string");
    const parts: Node[] = [];
    let n = this.root;
    for (; n.kind === "or"; n = n.right) parts.push(n.left);
    this.parts = [...parts, n];
  }

  /** Whether a line matches. `seen` learns which parts of the expression did. */
  test(line: BStr, columns: Columns, seen: Set<number> | null = null): boolean {
    if (!seen) return this.holds(this.root, line, columns);
    let hit = false;
    this.parts.forEach((p, i) => {
      if (!this.holds(p, line, columns)) return;
      hit = true;
      seen.add(i);
    });
    return hit;
  }

  isComplete(seen: ReadonlySet<number>): boolean {
    return seen.size === this.parts.length;
  }

  private holds(n: Node, line: BStr, c: Columns): boolean {
    if (n.kind === "pattern") {
      const m = n.pattern.find(line);
      if (m) c.hit = least(c.hit, m.from);
      return m !== null;
    }
    if (n.kind === "not") {
      const inner: Columns = { hit: c.miss, miss: c.hit };
      const holds = !this.holds(n.of, line, inner);
      c.hit = inner.miss;
      c.miss = inner.hit;
      return holds;
    }
    const left = this.holds(n.left, line, c);
    // Columns need every match there is.
    if (!this.o.columns && left === (n.kind === "or")) return left;
    const right = this.holds(n.right, line, c);
    return n.kind === "or" ? left || right : left && right;
  }

  /** The first match of any pattern in a line at or after a place, the longest of those that start there. */
  next(line: BStr, at: number): Span | null {
    let best: Span | null = null;
    for (const p of this.patterns) {
      const m = p.find(line, at);
      if (m && (!best || m.from < best.from || (m.from === best.from && m.to > best.to))) best = m;
    }
    return best;
  }
}

class Parser {
  private at = 0;
  constructor(private readonly tokens: readonly Token[]) {}

  run(): Node {
    const n = this.either();
    if (!n || this.at < this.tokens.length) throw fatal(`incomplete pattern expression group: ${this.word()}`);
    return n;
  }
  private word(): string {
    const t = this.tokens[this.at];
    return t === undefined ? "" : typeof t === "string" ? t : t.text;
  }

  private either(): Node | null {
    const left = this.both();
    if (!left || this.at >= this.tokens.length) return left;
    const right = this.either();
    return right ? { kind: "or", left, right } : left;
  }

  private both(): Node | null {
    const left = this.not();
    if (!left || this.tokens[this.at] !== "and") return left;
    this.at++;
    const right = this.both();
    if (!right) throw fatal("--and not followed by pattern expression");
    return { kind: "and", left, right };
  }

  private not(): Node | null {
    if (this.tokens[this.at] !== "not") return this.atom();
    this.at++;
    if (this.tokens[this.at] === "and") throw fatal("--not followed by non pattern expression");
    const of = this.not();
    if (!of) throw fatal("--not not followed by pattern expression");
    return { kind: "not", of };
  }

  private atom(): Node | null {
    const t = this.tokens[this.at];
    if (t === "and") throw fatal("--and not preceded by pattern expression");
    if (t === undefined || t === ")" || t === "not") return null;
    this.at++;
    if (t !== "(") return { kind: "pattern", pattern: t };
    const inner = this.either();
    if (!inner || this.tokens[this.at] !== ")") throw fatal("unmatched ( for expression group");
    this.at++;
    return inner;
  }
}
