import type { Context } from "../context.js";
import type { Config } from "../config/config.js";
import type { BStr } from "./bytes.js";
import { autoColor, colorWhen, YELLOW } from "./color.js";

/** Whether the user wants to see `advice.<key>`; `key` in its documented spelling, e.g. "detachedHead". */
export function adviceOn(ctx: Context, config: Config | null, key: string): boolean {
  const env = ctx.env["GIT_ADVICE"];
  if (env !== undefined && !ctx.envBool("GIT_ADVICE", true)) return false;
  return config?.bool(`advice.${key.toLowerCase()}`, true) ?? true;
}

/** Color for "hint:" lines; "" for none. */
export function adviceColor(ctx: Context, config: Config): BStr {
  const e = config.entry("color.advice") ?? config.entry("color.ui");
  const when = e ? colorWhen(e.value, e.key) : "auto";
  if (when === "never" || (when === "auto" && !autoColor(ctx, config, ctx.stderr))) return "";
  return config.color("color.advice.hint", YELLOW);
}

/** A hint with a note on how to turn it off, unless the user already chose to keep it. Null when it is turned off. */
export function adviceText(ctx: Context, config: Config | null, key: string, msg: BStr): BStr | null {
  if (!adviceOn(ctx, config, key)) return null;
  const explicit = config?.has(`advice.${key.toLowerCase()}`) ?? false;
  return explicit ? msg : `${msg}\nDisable this message with "git config set --global advice.${key} false"`;
}
export function advise(ctx: Context, config: Config | null, key: string, msg: BStr): void {
  const text = adviceText(ctx, config, key, msg);
  if (text !== null) ctx.hint(text);
}
