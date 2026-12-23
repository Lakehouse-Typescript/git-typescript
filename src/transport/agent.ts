import type { Context } from "../context.js";
import type { BStr } from "../util/bytes.js";
import { DEFAULT_AGENT } from "../version.js";

/** How we introduce ourselves to servers and clients. */
export function userAgent(ctx: Context): BStr {
  return (ctx.env["GIT_USER_AGENT"] ?? DEFAULT_AGENT).replace(/[^\x21-\x7e]/g, ".");
}
