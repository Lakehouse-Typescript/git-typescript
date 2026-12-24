import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { parseColor, RESET } from "../util/color.js";
import type { GraphStyle, LaneGraph } from "./graph-draw.js";

export const LANE_COLORS = ["red", "green", "yellow", "blue", "magenta", "cyan", "bold red", "bold green", "bold yellow", "bold blue", "bold magenta", "bold cyan"];

export function graphColors(repo: Repository): string[] {
  const set = repo.config.get("log.graphcolors");
  const out: string[] = [];
  for (const name of set === null ? LANE_COLORS : set.split(",")) {
    const c = parseColor(name.trim());
    if (c !== null) {
      out.push(c);
      continue;
    }
    repo.ctx.error(`invalid color value: ${name}`);
    repo.ctx.warning(`ignored invalid color '${name}' in log.graphColors`);
  }
  return out;
}

export function graphStyle(repo: Repository, o: { color: boolean; limit: number; indent: boolean | null }): GraphStyle {
  const colors = graphColors(repo);
  return { colors: o.color ? colors : [], reset: RESET, limit: o.limit, indent: o.indent ?? repo.config.bool("log.graphIndent", true) };
}

/** Text next to a graph: every line is led in by the next row of the graph. */
export class GraphText {
  private lineStart = true;

  constructor(
    readonly graph: LaneGraph | null,
    readonly prefix: BStr,
    private readonly out: (s: BStr) => void,
  ) {}

  /** The rows above a commit, and the one with the commit, which stays open. */
  begin(): void {
    const { graph, prefix } = this;
    if (!graph) return;
    let s = graph.commitShown ? this.lead() : "";
    while (!graph.commitShown) {
      const r = graph.row();
      s += prefix + r.text + (r.commit ? "" : "\n");
    }
    this.out(s);
    this.lineStart = false;
  }

  /** What leads in a line of its own. */
  private lead(): BStr {
    return this.prefix + (this.graph?.row().text ?? "");
  }

  write(text: BStr): void {
    if (text === "") return;
    if (!this.graph && this.prefix === "") {
      this.out(text);
      return;
    }
    let s = "";
    for (let at = 0; at < text.length; ) {
      const nl = text.indexOf("\n", at);
      const end = nl < 0 ? text.length : nl + 1;
      if (this.lineStart) s += this.lead();
      s += text.slice(at, end);
      this.lineStart = nl >= 0;
      at = end;
    }
    this.out(s);
  }

  /** The rows that are left once the text has ended. */
  rest(): void {
    const { graph, prefix } = this;
    if (!graph || graph.done) return;
    const rows: BStr[] = [];
    while (!graph.done) rows.push(prefix + graph.row().text);
    this.out(this.lineStart ? rows.map((r) => r + "\n").join("") : rows.map((r) => "\n" + r).join(""));
  }

  /** Lead-in for lines that others print. */
  padding(): BStr {
    return this.prefix + (this.graph?.padding() ?? "");
  }

  /** Set a commit apart from the one above. */
  gap(eol: BStr): void {
    this.out(this.prefix + (this.graph?.gap() ?? "") + eol);
  }

  /** The line between message and changes. It has a lead even where it only ends the message. */
  separate(line: BStr): void {
    this.out(this.lead() + line);
    this.lineStart = true;
  }

  /** Something ended the line without going through here. */
  newLine(): void {
    this.lineStart = true;
  }
}
