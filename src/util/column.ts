import type { Context } from "../context.js";
import { badVariable, type ConfigEntry } from "../config/config.js";
import type { Repository } from "../repository.js";
import type { BStr } from "./bytes.js";
import { ExitError } from "./errors.js";
import { displayWidth } from "./width.js";

export interface ColumnLayout {
  enabled: boolean;
  /** Fill columns first, rows first, or keep one item per line. */
  mode: "column" | "row" | "plain";
  /** Columns of different widths, to save space. */
  dense: boolean;
}

interface Wish {
  when: "always" | "never" | "auto";
  mode: ColumnLayout["mode"];
  dense: boolean;
}

/** Apply a list such as "auto,row,dense". Returns the text from the first word that is not understood, or null. */
function applyStyle(w: Wish, text: BStr): BStr | null {
  let layout = false;
  let when = false;
  for (const m of text.matchAll(/[^ ,]+/g)) {
    const word = m[0];
    if (word === "always" || word === "never" || word === "auto") {
      w.when = word;
      when = true;
    } else if (word === "column" || word === "row" || word === "plain") {
      w.mode = word;
      layout = true;
    } else if (word === "dense" || word === "nodense") w.dense = word === "dense";
    else return text.slice(m.index);
  }
  if (layout && !when) w.when = "always";
  return null;
}

/** Apply the value of an option, or refuse it. */
export function checkStyle(ctx: Context, text: BStr, w: Wish = { when: "never", mode: "column", dense: false }): void {
  const bad = applyStyle(w, text);
  if (bad === null) return;
  ctx.error(`unsupported option '${bad}'`);
  throw new ExitError(129);
}

function applyConfig(ctx: Context, w: Wish, e: ConfigEntry): void {
  const bad = e.value === null ? "" : applyStyle(w, e.value);
  if (bad === null) return;
  if (e.value === null) ctx.error(`missing value for '${e.key}'`);
  else {
    ctx.error(`unsupported option '${bad}'`);
    ctx.error(`invalid ${e.key} mode ${e.value}`);
  }
  throw badVariable(e);
}

export const checkColumnSetting = (ctx: Context, e: ConfigEntry): void => applyConfig(ctx, { when: "never", mode: "column", dense: false }, e);

/**
 * How to lay out a list, from column.ui, column.<command> and the command line.
 * `arg` is the value of --column: null when it was given without one, "never"
 * for --no-column, undefined when it was not given.
 */
export function columnLayout(ctx: Context, repo: Pick<Repository, "config"> | null, command: string, arg: BStr | null | undefined): ColumnLayout {
  const w: Wish = { when: "never", mode: "column", dense: false };
  for (const e of repo?.config.entries ?? []) {
    if (e.key === "column.ui" || (command !== "" && e.key === `column.${command}`)) applyConfig(ctx, w, e);
  }
  if (arg !== undefined) {
    w.when = "always";
    checkStyle(ctx, arg ?? "", w);
  }
  return { enabled: w.when === "always" || (w.when === "auto" && ctx.stdout.isTTY), mode: w.mode, dense: w.dense };
}

/** Width of the terminal, from COLUMNS or the terminal itself. */
export function terminalColumns(ctx: Context): number {
  const env = Number.parseInt(ctx.env["COLUMNS"] ?? "", 10);
  return env > 0 ? env : ctx.platform.columns() || 80;
}

export interface ColumnOptions {
  /** Space to fill; one less than the terminal by default. */
  width?: number;
  /** Text before each line. */
  indent?: BStr;
  /** Text after each line, newline included. */
  nl?: BStr;
  /** Blanks between columns. */
  padding?: number;
}

export function formatColumns(ctx: Context, items: readonly BStr[], layout: ColumnLayout, o: ColumnOptions = {}): BStr {
  const { indent = "", nl = "\n", padding = 1 } = o;
  if (items.length === 0) return "";
  if (!layout.enabled) return items.map((i) => i + "\n").join("");
  if (layout.mode === "plain") return items.map((i) => indent + i + nl).join("");
  const width = o.width ?? terminalColumns(ctx) - 1;
  const n = items.length;
  const len = items.map((i) => displayWidth(i));
  const cell = len.reduce((a, b) => Math.max(a, b), 0) + padding;
  let cols = Math.max(1, Math.floor((width - indent.length) / cell));
  let rows = Math.ceil(n / cols);
  const byColumn = layout.mode === "column";
  const at = (x: number, y: number): number => (byColumn ? x * rows + y : y * cols + x);

  let widths: number[] | null = null;
  if (layout.dense) {
    const measure = (): number[] => {
      const out = new Array<number>(cols).fill(0);
      for (let x = 0; x < cols; x++) {
        for (let y = 0; y < rows; y++) {
          const i = at(x, y);
          if (i < n && len[i]! > out[x]!) out[x] = len[i]!;
        }
      }
      return out;
    };
    widths = measure();
    while (rows > 1) {
      const had = { rows, cols, widths };
      rows--;
      cols = Math.ceil(n / rows);
      widths = measure();
      const total: number = widths.reduce((a, b) => a + b + padding, indent.length);
      if (total > width) {
        ({ rows, cols, widths } = had);
        break;
      }
    }
  }

  const out: BStr[] = [];
  for (let y = 0; y < rows; y++) {
    let line = indent;
    for (let x = 0; x < cols; x++) {
      const i = at(x, y);
      if (i >= n) break;
      line += items[i]!;
      const more = byColumn ? i + rows < n : x < cols - 1 && i < n - 1;
      if (more) line += " ".repeat(Math.max(0, (widths ? widths[x]! + padding : cell) - len[i]!));
    }
    out.push(line + nl);
  }
  return out.join("");
}
