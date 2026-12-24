import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import type { BStr } from "../util/bytes.js";
import { checkStyle, columnLayout, formatColumns, type ColumnLayout, type ColumnOptions } from "../util/column.js";
import { fatal } from "../util/errors.js";

export function column(c: Invocation): number {
  const { ctx } = c;
  let command: BStr | null = null;
  let mode: BStr | null | undefined;
  let raw: number | null = null;
  const o: ColumnOptions = {};
  const p = new Options(ctx, ["git column [<options>]"]);
  p.str("command", "name", "lookup config vars", (v) => (command = v));
  p.opt("mode", "style", "layout to use", (v, off) => {
    if (!off) checkStyle(ctx, v ?? "");
    mode = off ? "never" : v;
  });
  p.int("raw-mode", "n", "layout to use", (v) => (raw = v), { unsigned: true, noNeg: true });
  p.int("width", "n", "maximum width", (v) => (o.width = v));
  p.str("indent", "string", "padding space on left border", (v) => (o.indent = v ?? ""));
  p.str("nl", "string", "padding space on right border", (v) => (o.nl = v ?? "\n"));
  p.int("padding", "n", "padding space between columns", (v) => (o.padding = v));
  const rest = p.parse(c.args);
  if (command !== null && !/^--com/.test(c.args[0]!)) throw fatal("--command must be the first argument");
  if ((o.padding ?? 0) < 0) throw fatal("--padding must be non-negative");
  if (rest.length) throw p.usageError();
  if (!o.width || o.width < 0) delete o.width;

  let layout: ColumnLayout;
  if (raw !== null) {
    const bits: number = raw;
    layout = { enabled: (bits & 0x30) === 0x10, mode: (["column", "row", "plain"] as const)[bits & 15] ?? "plain", dense: (bits & 0x40) !== 0 };
  } else layout = columnLayout(ctx, c.maybeRepo, command ?? "", mode);
  ctx.out(formatColumns(ctx, Array.from(ctx.stdin.records(), (l) => (l.endsWith("\r") ? l.slice(0, -1) : l)), layout, o));
  return 0;
}
