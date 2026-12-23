import type { Config } from "../config/config.js";
import type { Context } from "../context.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";

type Policy = "always" | "never" | "user";

const SAFE = new Set(["http", "https", "git", "ssh"]);

/** Whether a kind of transport may be used; `fromUser` tells if the address was typed by the user. */
export function transportAllowed(ctx: Context, config: Config, kind: BStr, fromUser?: boolean): boolean {
  const list = ctx.env["GIT_ALLOW_PROTOCOL"];
  if (list !== undefined) return list.split(":").includes(kind);
  switch (policy(config, kind)) {
    case "always": return true;
    case "never": return false;
    case "user": return fromUser ?? ctx.envBool("GIT_PROTOCOL_FROM_USER", true);
  }
}

export function requireTransport(ctx: Context, config: Config, kind: BStr, fromUser?: boolean): void {
  if (!transportAllowed(ctx, config, kind, fromUser)) throw fatal(`transport '${kind}' not allowed`, "UNSUPPORTED");
}

function policy(config: Config, kind: BStr): Policy {
  for (const key of [`protocol.${kind}.allow`, "protocol.allow"]) {
    const v = config.get(key);
    if (v === null) continue;
    const l = v.toLowerCase();
    if (l === "always" || l === "never" || l === "user") return l;
    throw fatal(`unknown value for config '${key}': ${v}`, "CONFIG_INVALID");
  }
  if (SAFE.has(kind)) return "always";
  return kind === "ext" ? "never" : "user";
}
