import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { TASKS, type Task } from "./tasks.js";

/** Which tasks run when nobody names any. */

/** From rare to frequent. */
export const FREQUENCIES = ["weekly", "daily", "hourly"] as const;
export type Frequency = (typeof FREQUENCIES)[number];

export function parseFrequency(text: BStr): Frequency | null {
  return FREQUENCIES.find((f) => f === text.toLowerCase()) ?? null;
}

interface Strategy {
  /** For runs that a person or a command asks for. */
  readonly manual: readonly BStr[];
  readonly scheduled: Readonly<Record<BStr, Frequency>>;
}

const GEOMETRIC: Strategy = {
  manual: ["commit-graph", "geometric-repack", "pack-refs", "reflog-expire", "worktree-prune", "rerere-gc"],
  scheduled: {
    "commit-graph": "hourly",
    "geometric-repack": "daily",
    "pack-refs": "daily",
    "reflog-expire": "weekly",
    "worktree-prune": "weekly",
    "rerere-gc": "weekly",
  },
};

const STRATEGIES: Readonly<Record<string, Strategy>> = {
  gc: { manual: ["gc"], scheduled: { gc: "daily" } },
  geometric: GEOMETRIC,
  incremental: {
    manual: ["gc"],
    scheduled: { prefetch: "hourly", "commit-graph": "hourly", "loose-objects": "daily", "incremental-repack": "daily", "pack-refs": "weekly" },
  },
};
/** Nothing happens behind the user's back until they choose something. */
const USUAL: Strategy = { manual: GEOMETRIC.manual, scheduled: {} };

export function tasksFor({ config }: Repository, when: Frequency | null): Task[] {
  const name = config.get("maintenance.strategy");
  const strategy = name === null ? USUAL : STRATEGIES[name.toLowerCase()];
  if (!strategy) throw fatal(`unknown maintenance strategy: '${name}'`, "INVALID_ARGUMENT");
  return TASKS.filter((t) => {
    const usual = when === null ? strategy.manual.includes(t.name) : strategy.scheduled[t.name] !== undefined;
    const enabled = config.bool(`maintenance.${t.name}.enabled`, usual);
    if (!enabled || when === null) return enabled;
    const own = config.get(`maintenance.${t.name}.schedule`);
    const frequency = own === null ? strategy.scheduled[t.name] : parseFrequency(own);
    return frequency != null && FREQUENCIES.indexOf(frequency) >= FREQUENCIES.indexOf(when);
  });
}
