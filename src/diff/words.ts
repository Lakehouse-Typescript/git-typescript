import { splitLines, type BStr } from "../util/bytes.js";
import type { DiffColors } from "./colors.js";
import type { DiffOptions } from "./options.js";
import { diffLines, type XdiffOptions } from "./xdiff.js";

/** Word-by-word differences inside the changed parts of a hunk. */

interface Style {
  color: BStr;
  before: BStr;
  after: BStr;
}
interface Styles {
  old: Style;
  new: Style;
  context: Style;
  newline: BStr;
}

function stylesFor(mode: "plain" | "color" | "porcelain", c: DiffColors): Styles {
  if (mode === "porcelain") {
    return {
      old: { color: c.old, before: "-", after: "\n" },
      new: { color: c.new, before: "+", after: "\n" },
      context: { color: c.context, before: " ", after: "\n" },
      newline: "~\n",
    };
  }
  const plain = mode === "plain";
  return {
    old: { color: c.old, before: plain ? "[-" : "", after: plain ? "-]" : "" },
    new: { color: c.new, before: plain ? "{+" : "", after: plain ? "+}" : "" },
    context: { color: c.context, before: "", after: "" },
    newline: "\n",
  };
}

interface Word {
  from: number;
  to: number;
}

/** Collects removed and added lines, and prints them mixed once the next unchanged line comes. */
export class WordDiff {
  private before = "";
  private after = "";
  private readonly styles: Styles;
  /** Whether the next output starts a line, for the line prefix. */
  private lineStart = true;
  constructor(
    private readonly write: (s: BStr) => void,
    private readonly opts: DiffOptions,
    private readonly colors: DiffColors,
    private readonly words: RegExp | null,
    private readonly line: XdiffOptions,
  ) {
    this.styles = stylesFor(opts.wordDiff as "plain", colors);
  }

  removed(line: BStr): void {
    this.before += line;
  }
  added(line: BStr): void {
    this.after += line;
  }
  context(line: BStr): void {
    this.flush();
    const { context, reset } = this.colors;
    const body = line.replace(/\n$/, "");
    const lead = this.opts.linePrefix;
    if (this.opts.wordDiff === "porcelain") this.write(`${lead}${context} ${body}${reset}\n${lead}~\n`);
    else this.write(`${lead}${body === "" ? "" : `${context}${body}${reset}`}${line.endsWith("\n") ? "\n" : ""}`);
  }

  private print(s: Style, text: BStr): void {
    const lead = this.opts.linePrefix;
    let at = 0;
    while (at < text.length) {
      let nl = text.indexOf("\n", at);
      const end = nl < 0 ? text.length : nl;
      if (this.lineStart) this.write(lead);
      if (end > at) {
        const seg = `${s.before}${text.slice(at, end)}${s.after}`;
        this.write(s.color === "" ? seg : `${s.color}${seg}${this.colors.reset}`);
      }
      if (nl < 0) {
        this.lineStart = false;
        return;
      }
      this.write(this.styles.newline);
      this.lineStart = true;
      nl++;
      at = nl;
    }
  }

  private split(text: BStr): Word[] {
    const out: Word[] = [];
    const re = this.words;
    if (!re) {
      const w = /[^\t-\r ]+/g;
      for (let m = w.exec(text); m; m = w.exec(text)) out.push({ from: m.index, to: m.index + m[0].length });
      return out;
    }
    let at = 0;
    while (at < text.length) {
      re.lastIndex = at;
      const m = re.exec(text);
      if (!m) break;
      if (m[0] === "") {
        at = m.index + 1;
        continue;
      }
      const nl = m[0].indexOf("\n");
      const to = m.index + (nl < 0 ? m[0].length : nl);
      if (to > m.index) out.push({ from: m.index, to });
      at = Math.max(to, m.index + 1);
    }
    return out;
  }

  flush(): void {
    const { before, after, styles } = this;
    this.before = "";
    this.after = "";
    if (before === "" && after === "") return;
    this.lineStart = true;
    if (after === "") {
      this.print(styles.old, before);
      return;
    }
    const x = this.split(before);
    const y = this.split(after);
    const changes = diffLines(x.map((w) => before.slice(w.from, w.to) + "\n"), y.map((w) => after.slice(w.from, w.to) + "\n"), this.line);
    let at = 0;
    const span = (l: readonly Word[], from: number, len: number, text: BStr): Word => {
      if (len === 0) {
        const p = from === 0 ? 0 : l[from - 1]!.to;
        return { from: p, to: p };
      }
      void text;
      return { from: l[from]!.from, to: l[from + len - 1]!.to };
    };
    for (const c of changes) {
      const o = span(x, c.a, c.aLen, before);
      const n = span(y, c.b, c.bLen, after);
      if (at < n.from) this.print(styles.context, after.slice(at, n.from));
      if (o.from !== o.to) this.print(styles.old, before.slice(o.from, o.to));
      if (n.from !== n.to) this.print(styles.new, after.slice(n.from, n.to));
      at = n.to;
    }
    if (at < after.length) this.print(styles.context, after.slice(at));
  }
}

export { splitLines };
