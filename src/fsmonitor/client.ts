import { childEnv } from "../cli/main.js";
import type { Repository } from "../repository.js";
import { bin, concat, unbin, type BStr } from "../util/bytes.js";
import { frame, unframe } from "./wire.js";
import { socketPath } from "./place.js";

/** Send a command to the daemon of this work tree and return its answer; null when none is running. */
export function tellDaemon(repo: Repository, command: BStr): BStr | null {
  const s = repo.ctx.platform.network?.unixSync?.(socketPath(repo));
  if (!s) return null;
  try {
    s.write(unbin(frame(command)));
    const parts: Uint8Array[] = [];
    for (let b = s.read(); b !== null; b = s.read()) parts.push(b);
    return unframe(bin(concat(parts)));
  } catch {
    return null;
  } finally {
    s.close();
  }
}

export function daemonListens(repo: Repository): boolean {
  const s = repo.ctx.platform.network?.unixSync?.(socketPath(repo));
  s?.close();
  return !!s;
}

/** What the daemon saw since a token, starting it first when necessary; null without an answer. */
export function askDaemon(repo: Repository, since: BStr): BStr | null {
  const { ctx } = repo;
  const { trace } = ctx;
  return trace.region("fsm_client", "query", () => {
    trace.data("fsm_client", "query/command", since);
    let answer = tellDaemon(repo, since);
    if (answer === null && ctx.canSpawn) {
      ctx.run(["git", "fsmonitor--daemon", "start"], { env: childEnv(ctx), stderr: "ignore", traceAs: { cls: "fsmonitor" } });
      answer = tellDaemon(repo, since);
    }
    if (answer !== null) trace.data("fsm_client", "query/response-length", answer.length);
    return answer;
  });
}
