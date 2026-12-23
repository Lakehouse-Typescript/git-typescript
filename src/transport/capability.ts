import type { Config } from "../config/config.js";
import type { Context } from "../context.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { userAgent } from "./agent.js";
import type { Greeting } from "./remote-refs.js";

/** Where an exchange belongs; listing refs needs no repository. */
export type Place = Pick<Repository, "ctx" | "config">;

/** Who wants to talk. */
export interface Party {
  ctx: Context;
  config: Config;
  repo: Repository | null;
}

/** Our name and, when configured, the id of this session, as far as the server wants to know them. */
export function introduce(repo: Place, greeting: Greeting): BStr[] {
  const { ctx, config } = repo;
  const { caps } = greeting;
  return [
    ...(caps.has("agent") ? [`agent=${userAgent(ctx)}`] : []),
    ...(caps.has("session-id") && config.bool("transfer.advertisesid", false) ? [`session-id=${ctx.trace.sessionId()}`] : []),
  ];
}

/** Traces who is at the other end. */
export function traceGreeting(ctx: Context, greeting: Greeting): void {
  const { trace } = ctx;
  trace.data("transfer", "negotiated-version", greeting.version);
  const sid = greeting.caps.get("session-id");
  if (sid !== null) trace.data("transfer", "server-sid", sid);
}

export function checkServerOptions(options: readonly BStr[] | undefined, greeting: Greeting, hint: (s: string) => void): void {
  if (!options?.length) return;
  if (greeting.version < 2) {
    hint("see protocol.version in 'git help config' for more details");
    throw fatal("server options require protocol version 2 or later", "UNSUPPORTED");
  }
  if (!greeting.caps.has("server-option")) throw fatal("server doesn't support 'server-option'", "UNSUPPORTED");
}
