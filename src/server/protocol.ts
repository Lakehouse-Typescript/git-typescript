import type { Context } from "../context.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { userAgent } from "../transport/agent.js";

/** Highest protocol version that GIT_PROTOCOL offers and we know. */
export function requestedVersion(ctx: Context): 0 | 1 | 2 {
  let best = 0;
  for (const part of (ctx.env["GIT_PROTOCOL"] ?? "").split(":")) {
    if (part === "version=1" || part === "version=2") best = Math.max(best, Number(part.slice(8)));
  }
  return best as 0 | 1 | 2;
}

/** "agent=..." and, when configured, "session-id=...". */
export function identityCaps(repo: Repository): { agent: BStr; session: BStr | null } {
  const { ctx } = repo;
  return { agent: `agent=${userAgent(ctx)}`, session: repo.config.bool("transfer.advertisesid") ? `session-id=${ctx.trace.sessionId()}` : null };
}
