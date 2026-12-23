import type { Context } from "../context.js";
import { wantsAutoColor } from "../diff/options.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { BLUE, BOLD, colorWhen, RED, RESET } from "../util/color.js";

/** Colors of questions and menus, by color.interactive and color.interactive.<slot>. */
export interface PromptColors {
  header: BStr;
  prompt: BStr;
  help: BStr;
  error: BStr;
  reset: BStr;
  /** Whether there are colors at all. */
  on: boolean;
}

export function promptColors(repo: Repository): PromptColors {
  const { config, ctx } = repo;
  const wish = config.entry("color.interactive") ?? config.entry("color.ui");
  const when = wish ? colorWhen(wish.value, wish.key) : "auto";
  if (when === "never" || (when === "auto" && !wantsAutoColor(repo, ctx.stdout))) return { header: "", prompt: "", help: "", error: "", reset: "", on: false };
  const slot = (name: string, standard: BStr): BStr => config.color(`color.interactive.${name}`, standard);
  const strong = (c: BStr): BStr => `${BOLD.slice(0, -1)};${c.slice(2)}`;
  return { header: slot("header", BOLD), prompt: slot("prompt", strong(BLUE)), help: slot("help", strong(RED)), error: slot("error", strong(RED)), reset: slot("reset", RESET), on: true };
}

/** Ask and read a line; null at the end of the input. */
export function ask(ctx: Context, text: BStr): BStr | null {
  ctx.out(text);
  ctx.stdout.flush();
  return ctx.stdin.readLine()?.replace(/\r$/, "") ?? null;
}

/** Reads answers of one letter: with interactive.singleKey a key is enough. */
export class KeyReader {
  private readonly single: boolean;

  constructor(private readonly repo: Repository) {
    this.single = repo.config.bool("interactive.singlekey", false);
    if (this.single && !this.canReadKeys()) repo.ctx.warning("reading single keystrokes not supported on this platform; reading line instead");
  }

  private canReadKeys(): boolean {
    const { ctx } = this.repo;
    return ctx.stdin.isTTY && ctx.platform.readKey !== undefined;
  }

  /** The answer, or null at the end of the input. */
  read(prompt: BStr): BStr | null {
    const { ctx } = this.repo;
    if (!this.single) return ask(ctx, prompt);
    let answer: BStr | null;
    if (this.canReadKeys()) {
      ctx.out(prompt);
      ctx.stdout.flush();
      answer = ctx.platform.readKey!();
    } else answer = ask(ctx, prompt);
    if (answer !== null) ctx.out(answer.replace(/[\r\n]+$/, "") + "\n");
    return answer;
  }
}
