import type { BStr } from "../util/bytes.js";
import type { DiffOptions } from "./options.js";
import type { ContentLine } from "./painter.js";
import { lineKey } from "./xdiff.js";

/** Finding lines that were taken out in one place and put back in another. */

/** Blocks with fewer letters and digits than this are too ordinary to call moved. */
const MIN_ALNUM = 20;

interface Node {
  line: ContentLine;
  key: BStr;
  /** Position among all lines, so that neighbours can be found. */
  at: number;
  indent: number;
}
interface Candidate {
  node: Node;
  /** Indentation difference of the block, for allow-indentation-change. */
  shift: number | null;
}

function indentWidth(s: BStr): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === " ") n++;
    else if (c === "\t") n += 8 - (n % 8);
    else if (c === "\f" || c === "\v" || c === "\r") n = 0;
    else if (c === "\n") return -1;
    else return n;
  }
  return -1;
}

export function markMoved(lines: ContentLine[], opts: DiffOptions): void {
  const { colorMoved: mode, colorMovedWs: ws } = opts;
  if (mode === "no") return;
  const key = (t: BStr): BStr => {
    const s = t.replace(/\n$/, "");
    return ws.indentation ? s.replace(/^[\t-\r ]+/, "") : lineKey(s, { all: ws.all, change: ws.change, atEol: ws.atEol });
  };
  const nodes: (Node | null)[] = lines.map((line, at) => (line.kind === "context" ? null : { line, at, key: key(line.text), indent: ws.indentation ? indentWidth(line.text) : 0 }));
  const removed = new Map<BStr, Node[]>();
  const added = new Map<BStr, Node[]>();
  for (const n of nodes) {
    if (!n) continue;
    const m = n.line.kind === "old" ? removed : added;
    const l = m.get(n.key);
    if (l) l.push(n);
    else m.set(n.key, [n]);
  }

  let block: Candidate[] = [];
  let kind: ContentLine["kind"] = "context";
  let length = 0;
  let alternative = false;
  const isMoved = (n: number): boolean => lines[n]?.moved !== undefined;

  /** Forget the block that ends before `end` if it is too small. */
  const settle = (end: number): boolean => {
    if (mode === "plain") return length > 0;
    let alnum = 0;
    for (let i = end - length; i < end; i++) {
      for (const c of lines[i]!.text) if (/[0-9A-Za-z]/.test(c) && ++alnum >= MIN_ALNUM) return true;
    }
    for (let i = end - length; i < end; i++) delete lines[i]!.moved;
    return false;
  };

  for (let n = 0; n < lines.length; n++) {
    const node = nodes[n];
    if (!node) {
      settle(n);
      block = [];
      length = 0;
      kind = "context";
      alternative = false;
      continue;
    }
    const matches = (node.line.kind === "old" ? added : removed).get(node.key) ?? [];
    if (mode === "plain") {
      if (matches.length) node.line.moved = { alternative: false, dimmed: false };
      continue;
    }
    if (block.length && node.line.kind !== kind) {
      settle(n);
      block = [];
      length = 0;
    }
    kind = node.line.kind;
    // Follow every place the block could have come from by one line.
    const grown: Candidate[] = [];
    for (const c of block) {
      const next = nodes[c.node.at + 1];
      if (!next || next.line.kind !== c.node.line.kind || next.key !== node.key) continue;
      if (ws.indentation) {
        const shift = node.indent < 0 ? null : node.indent - next.indent;
        if (shift !== null && c.shift !== null && shift !== c.shift) continue;
        grown.push({ node: next, shift: c.shift ?? shift });
      } else grown.push({ node: next, shift: 0 });
    }
    if (grown.length === 0) {
      const kept = settle(n);
      if (!kept && length > 1) {
        // A better block may start further down in the one just dropped.
        n -= length;
        length = 0;
        block = [];
        continue;
      }
      const again = kept && length > 0;
      block = matches.map((m) => ({ node: m, shift: ws.indentation ? (node.indent < 0 ? null : node.indent - m.indent) : 0 }));
      if (block.length && again && isMoved(n - 1)) alternative = !alternative;
      else alternative = false;
      length = 0;
    } else block = grown;
    if (block.length) {
      length++;
      node.line.moved = { alternative: mode === "blocks" ? false : alternative, dimmed: false };
    }
  }
  settle(lines.length);
  if (mode === "dimmed-zebra") dim(lines);
}

/** Only the lines where one moved block meets another stay bright. */
function dim(lines: ContentLine[]): void {
  const kindOf = (l: ContentLine | undefined): string => (l?.moved ? `${l.kind}${l.moved.alternative ? 1 : 0}` : "");
  const plan: boolean[] = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    const own = kindOf(l);
    if (own === "") {
      plan.push(false);
      continue;
    }
    const prev = kindOf(lines[i - 1]);
    const next = kindOf(lines[i + 1]);
    const meets = (o: string): boolean => o !== "" && o !== own && o.slice(0, 3) === own.slice(0, 3);
    plan.push(!meets(prev) && !meets(next));
  }
  lines.forEach((l, i) => {
    if (l.moved) l.moved.dimmed = plan[i]!;
  });
}
