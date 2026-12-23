import type { Context } from "../context.js";
import type { BStr } from "../util/bytes.js";
import { formatTz, parseDate, type GitDate } from "../util/date.js";
import { fatal } from "../util/errors.js";

export type DateFormat = "raw" | "raw-permissive" | "rfc2822" | "now";
export const DATE_FORMATS: readonly string[] = ["raw", "raw-permissive", "rfc2822", "now"] satisfies DateFormat[];

const TIME_LIMIT = 1n << 64n;

const written = (d: GitDate): string => `${d.time} ${formatTz(d.tz)}`;

/** Bring the "Name <address> date" of a stream into the form that commits and tags store. */
export function readIdentity(ctx: Context, text: BStr, format: DateFormat): BStr {
  const s = text.startsWith("<") ? " " + text : text;
  const at = s.search(/[<>]/);
  if (at < 0 || s[at] !== "<") throw fatal(`missing < in ident string: ${s}`);
  if (at > 0 && s[at - 1] !== " ") throw fatal(`missing space before < in ident string: ${s}`);
  const more = s.slice(at + 1).search(/[<>]/);
  const end = at + 1 + more;
  if (more < 0 || s[end] !== ">") throw fatal(`missing > in ident string: ${s}`);
  if (s[end + 1] !== " ") throw fatal(`missing space after > in ident string: ${s}`);
  return s.slice(0, end + 2) + readDate(ctx, s.slice(end + 2), format, s);
}

function readDate(ctx: Context, date: BStr, format: DateFormat, whole: BStr): BStr {
  if (format === "now") {
    if (date !== "now") throw fatal(`date in ident must be 'now': ${whole}`);
    const time = ctx.clock.now();
    return written({ time, tz: ctx.clock.offset(time) });
  }
  if (format === "rfc2822") {
    const d = parseDate(date, ctx.clock);
    if (!d) throw fatal(`invalid rfc2822 date "${date}" in ident: ${whole}`);
    return written(d);
  }
  const m = /^\s*[+-]?(\d+) [+-](\d+)$/.exec(date);
  if (!m || BigInt(m[1]!) >= TIME_LIMIT || BigInt(m[2]!) >= TIME_LIMIT || (format === "raw" && Number(m[2]) > 1400)) {
    throw fatal(`invalid raw date "${date}" in ident: ${whole}`);
  }
  return date;
}
