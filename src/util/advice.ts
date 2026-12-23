import type { Context } from "../context.js";
import type { Config } from "../config/config.js";
import type { BStr } from "./bytes.js";

/** Whether the user wants to see `advice.<key>`; `key` in its documented spelling, e.g. "detachedHead". */
export function adviceOn(ctx: Context, config: Config | null, key: string): boolean {
  const env = ctx.env["GIT_ADVICE"];
  if (env !== undefined && !ctx.envBool("GIT_ADVICE", true)) return false;
  return config?.bool(`advice.${key.toLowerCase()}`, true) ?? true;
}

/** Print a hint, with a note on how to turn it off unless the user already chose to keep it. */
export function advise(ctx: Context, config: Config | null, key: string, msg: BStr): void {
  if (!adviceOn(ctx, config, key)) return;
  const explicit = config?.has(`advice.${key.toLowerCase()}`) ?? false;
  ctx.hint(explicit ? msg : `${msg}\nDisable this message with "git config set advice.${key} false"`);
}
