import type { BStr } from "../util/bytes.js";
import type { Output } from "../util/io.js";
import { wellFormed } from "../util/width.js";
import type { DiffColors } from "./colors.js";
import type { DiffOptions } from "./options.js";
import { checkWs, type WsPart, type WsRule } from "./whitespace.js";

/** Which of its colors a moved line gets. */
export interface Moved {
  alternative: boolean;
  dimmed: boolean;
}

/** One line of patch output before it is put into colors. */
export type PatchLine =
  | { kind: "raw"; text: BStr }
  | { kind: "finished"; text: BStr }
  /** `tab` marks the end of a file name with blanks. */
  | { kind: "meta"; text: BStr; tab: boolean }
  | { kind: "hunk"; range: BStr; func: BStr }
  | { kind: "incomplete" }
  | { kind: "context" | "old" | "new"; text: BStr; rule: WsRule; atEof?: boolean; moved?: Moved };
export type ContentLine = Extract<PatchLine, { moved?: Moved }>;

/** Writes patch lines, right away or, when moved code is to be found first, all at the end. */
export class Painter {
  private queue: PatchLine[] | null;
  /** Nothing is printed: only the question whether there are changes matters. */
  readonly silent: boolean;
  constructor(
    readonly out: Output,
    readonly opts: DiffOptions,
    readonly colors: DiffColors,
    o: { defer?: boolean; silent?: boolean } = {},
  ) {
    this.queue = o.defer ? [] : null;
    this.silent = o.silent ?? false;
  }

  put(l: PatchLine): void {
    if (this.silent) return;
    if (this.queue) this.queue.push(l);
    else this.out.write(this.render(l));
  }
  /** Several finished lines that take no color. */
  raw(text: BStr): void {
    this.put({ kind: "raw", text });
  }
  /** Output that went through another painter. */
  finished(text: BStr): void {
    this.put({ kind: "finished", text });
  }
  meta(text: BStr, tab = false): void {
    this.put({ kind: "meta", text, tab });
  }

  flush(mark: (lines: ContentLine[]) => void): void {
    const q = this.queue;
    if (!q) return;
    mark(q.filter((l): l is ContentLine => l.kind === "old" || l.kind === "new" || l.kind === "context"));
    for (const l of q) this.out.write(this.render(l));
    this.queue = [];
  }

  private render(l: PatchLine): BStr {
    const c = this.colors;
    const lead = this.opts.linePrefix;
    switch (l.kind) {
      case "raw": return lead === "" ? l.text : l.text.replace(/^(?=[^])/gm, () => lead);
      case "finished": return l.text;
      case "meta": return `${lead}${c.meta}${l.text}${c.reset}${l.tab ? "\t" : ""}\n`;
      case "hunk": {
        // Long titles were cut somewhere, maybe inside a character.
        const func = wellFormed(l.func);
        const tail = func === "" ? "" : `${c.context} ${c.reset}${c.func}${func}${c.reset}`;
        return `${lead}${c.frag}${l.range}${c.reset}${tail}\n`;
      }
      case "incomplete": return `${lead}${c.context}\\ No newline at end of file${c.reset}\n`;
      default: return lead + this.content(l);
    }
  }

  private content(l: ContentLine): BStr {
    const c = this.colors;
    const { opts } = this;
    const sign = opts.indicators[l.kind];
    const full = l.text.endsWith("\n");
    const bad = l.rule.incompleteLine && opts.wsErrorHighlight[l.kind];
    const missing = full ? "" : `\n${opts.linePrefix}${bad ? c.whitespace : c.context}\\ No newline at end of file${c.reset}\n`;
    if (c.reset === "") {
      if (l.kind === "context" && opts.suppressBlankEmpty && l.text === "\n") return "\n";
      return sign + l.text + missing;
    }
    let set = c[l.kind];
    if (l.moved && l.kind !== "context") set = c[`${l.kind}Moved${l.moved.alternative ? "Alternative" : ""}${l.moved.dimmed ? "Dimmed" : ""}`];
    if (l.kind === "context" && opts.suppressBlankEmpty && l.text === "\n") return "\n";
    if (!opts.wsErrorHighlight[l.kind]) {
      return paintLine(set, c.reset, sign + l.text) + missing;
    }
    if (l.kind === "new" && l.atEof) return paintLine(c.whitespace, c.reset, sign + l.text) + missing;
    return paintLine(set, c.reset, sign) + highlight(l.text, l.rule, set, c) + missing;
  }
}

/** Color a line but keep its line ending outside. */
export function paintLine(set: BStr, reset: BStr, text: BStr): BStr {
  const end = /\r?\n?$/.exec(text)![0];
  const body = text.slice(0, text.length - end.length);
  return body === "" && set === "" ? text : `${set}${body}${reset}${end}`;
}

/** A line with its whitespace errors marked. */
export function highlight(text: BStr, rule: WsRule, set: BStr, c: DiffColors): BStr {
  const parts: WsPart[] = [];
  checkWs(text, rule, parts);
  let s = "";
  for (const p of parts) s += p.kind === "plain" ? p.text : `${p.kind === "bad" ? c.whitespace : set}${p.text}${c.reset}`;
  return s;
}
