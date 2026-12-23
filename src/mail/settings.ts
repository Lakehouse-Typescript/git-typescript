import { badVariable, type Config } from "../config/config.js";
import type { Context } from "../context.js";
import type { MailRules, QuotedCr } from "./mailinfo.js";

export const isQuotedCr = (v: string): v is QuotedCr => v === "nowarn" || v === "warn" || v === "strip";

/** How mails are read unless options say otherwise. */
export function mailSettings(ctx: Context, config: Config): MailRules {
  const quotedCr = config.entry("mailinfo.quotedcr");
  const action = quotedCr?.value ?? "warn";
  if (!isQuotedCr(action)) {
    ctx.error(`bad action '${action}' for 'mailinfo.quotedcr'`);
    throw badVariable(quotedCr!);
  }
  return {
    keepSubject: false,
    keepBrackets: false,
    messageId: false,
    charset: config.get("i18n.commitencoding") ?? "UTF-8",
    scissors: config.bool("mailinfo.scissors") ?? false,
    inBodyHeaders: true,
    quotedCr: action,
  };
}
