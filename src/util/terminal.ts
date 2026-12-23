import type { Context } from "../context.js";
import type { BStr } from "./bytes.js";
import { fatal, strerror } from "./errors.js";

/** Ask on the terminal itself, whatever standard input is. */
export function askTerminal(ctx: Context, prompt: BStr, echo: boolean): BStr {
  if (!ctx.envBool("GIT_TERMINAL_PROMPT", true)) throw fatal(`could not read ${prompt}terminal prompts disabled`, "AUTH_REQUIRED");
  try {
    if (!ctx.platform.askTerminal) throw Object.assign(new Error("no terminal"), { code: "ENXIO" });
    return ctx.platform.askTerminal(prompt, echo);
  } catch (e) {
    throw fatal(`could not read ${prompt}${strerror(e)}`, "AUTH_REQUIRED");
  }
}
