import type { Context } from "../context.js";
import { trimBytes, type BStr } from "../util/bytes.js";
import { RESET } from "../util/color.js";
import { fatal, type GitError } from "../util/errors.js";
import { perlQuote, pythonQuote, shQuote, tclQuote } from "../util/quote.js";
import { displayWidth } from "../util/width.js";
import { AtomScope, type Atom, type Control, type Position } from "./atoms.js";
import { RefItem } from "./item.js";

export type QuoteStyle = "none" | "shell" | "perl" | "python" | "tcl";

const QUOTERS: Record<QuoteStyle, (s: BStr) => BStr> = { none: (s) => s, shell: shQuote, perl: perlQuote, python: pythonQuote, tcl: tclQuote };

/** The format has a "%(" without its ")". */
export class BadFormat extends Error {
  constructor(at: BStr) {
    super(`malformed format string ${at}`);
  }
  /** What a command says that cannot go on without it. */
  refusal(ctx: Context): GitError {
    ctx.error(this.message);
    return fatal("unable to parse format string", "INVALID_ARGUMENT");
  }
}

type Node = BStr | Atom | Block;
interface Block {
  open: Extract<Control, { t: "if" | "align" }>;
  /** Condition of an if, contents of an align. */
  first: Node[];
  then: Node[] | null;
  else: Node[] | null;
}
const isBlock = (n: Node): n is Block => typeof n !== "string" && "open" in n;

function pad(s: BStr, width: number, position: Position): BStr {
  // What is aligned ends at a NUL.
  const nul = s.indexOf("\0");
  if (nul >= 0) s = s.slice(0, nul);
  const room = width - displayWidth(s, false);
  if (room <= 0) return s;
  const left = position === "left" ? 0 : position === "right" ? room : room >> 1;
  return " ".repeat(left) + s + " ".repeat(room - left);
}

/** A parsed --format, ready to be filled in for any number of refs. */
export class RefFormat {
  private readonly parts: (BStr | Atom)[] = [];
  private tree: Node[] | null = null;
  private readonly endReset: boolean;
  private readonly quoter: (s: BStr) => BStr;

  constructor(
    readonly text: BStr,
    readonly scope: AtomScope,
    quote: QuoteStyle = "none",
  ) {
    this.quoter = QUOTERS[quote];
    let paints = false;
    let lit = "";
    const flush = (): void => {
      if (lit !== "") this.parts.push(lit);
      lit = "";
    };
    for (let at = 0; at < text.length; ) {
      const p = text.indexOf("%", at);
      if (p < 0) {
        lit += text.slice(at);
        break;
      }
      lit += text.slice(at, p);
      const next = text[p + 1];
      if (next === "(") {
        const end = text.indexOf(")", p);
        if (end < 0) throw new BadFormat(text.slice(p));
        const atom = scope.atom(text.slice(p + 2, end));
        if (atom.binary && quote !== "none" && quote !== "perl") throw fatal(`--format=${atom.name.replace(/:.*/, "")} cannot be used with --python, --shell, --tcl`);
        if (atom.paints !== undefined) paints = atom.paints;
        flush();
        this.parts.push(atom);
        at = end + 1;
      } else if (next === "%") {
        lit += "%";
        at = p + 2;
      } else if (/^[0-9a-fA-F]{2}/.test(text.slice(p + 1, p + 3))) {
        lit += String.fromCharCode(parseInt(text.slice(p + 1, p + 3), 16));
        at = p + 3;
      } else {
        lit += "%";
        at = p + 1;
      }
    }
    flush();
    this.endReset = paints;
  }

  /** Nest the blocks. Mistakes only matter once there is something to format. */
  private build(): Node[] {
    const top: Node[] = [];
    const stack: Block[] = [];
    let out = top;
    for (const p of this.parts) {
      const c = typeof p === "string" ? undefined : p.control;
      if (!c) {
        out.push(p);
        continue;
      }
      const cur = stack[stack.length - 1];
      const inIf = cur?.open.t === "if";
      switch (c.t) {
        case "if":
        case "align": {
          const b: Block = { open: c, first: [], then: null, else: null };
          out.push(b);
          stack.push(b);
          out = b.first;
          break;
        }
        case "then":
          if (!cur || !inIf) throw fatal("format: %(then) atom used without a %(if) atom");
          if (cur.then) throw fatal(`format: %(then) atom used ${cur.else ? "after %(else)" : "more than once"}`);
          out = cur.then = [];
          break;
        case "else":
          if (!cur || !inIf) throw fatal("format: %(else) atom used without a %(if) atom");
          if (!cur.then) throw fatal("format: %(else) atom used without a %(then) atom");
          if (cur.else) throw fatal("format: %(else) atom used more than once");
          out = cur.else = [];
          break;
        case "end": {
          if (!cur) throw fatal("format: %(end) atom used without corresponding atom");
          if (inIf && !cur.then) throw fatal("format: %(if) atom used without a %(then) atom");
          stack.pop();
          const up = stack[stack.length - 1];
          out = up ? (up.else ?? up.then ?? up.first) : top;
          break;
        }
      }
    }
    if (stack.length) throw fatal("format: %(end) atom missing");
    return top;
  }

  private value(n: Node, x: RefItem): BStr {
    if (typeof n === "string") return n;
    if (!isBlock(n)) return n.text(x);
    const first = this.join(n.first, x);
    const { open } = n;
    if (open.t === "align") return pad(first, open.width, open.position);
    const holds = open.equals === null ? trimBytes(first) !== "" : (first === open.equals) !== open.negate;
    return this.join((holds ? n.then : n.else) ?? [], x);
  }
  private join(nodes: readonly Node[], x: RefItem): BStr {
    let s = "";
    for (const n of nodes) s += this.value(n, x);
    return s;
  }

  format(x: RefItem): BStr {
    const tree = (this.tree ??= this.build());
    let s = "";
    for (const n of tree) s += typeof n === "string" ? n : this.quoter(this.value(n, x));
    if (this.endReset && this.scope.color) s += this.quoter(RESET);
    return s;
  }
}

