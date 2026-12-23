import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import type { MonitorAnswer } from "../worktree/fsmonitor.js";

export function askDaemon(_repo: Repository, since: BStr): MonitorAnswer {
  return { token: since, paths: null };
}
