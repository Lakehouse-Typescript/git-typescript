import type { Repository } from "../repository.js";
import { readRebase, type RebaseMode } from "../transport/pull.js";
import type { BStr } from "../util/bytes.js";

/** What the configuration says about a local branch and other repositories. */
export interface TrackingBranch {
  name: BStr;
  remote: BStr | null;
  pushRemote: BStr | null;
  /** Refs on the remote, `refs/heads/` left out. */
  merge: BStr[];
  rebase: RebaseMode;
}

/** All configured branches by name. Odd settings are complained about. */
export function trackingBranches(repo: Repository): TrackingBranch[] {
  const { config, ctx } = repo;
  const out = new Map<BStr, TrackingBranch>();
  for (const e of config.entries) {
    const m = /^branch\.([^]+)\.(remote|merge|rebase|pushremote)$/.exec(e.key);
    if (!m) continue;
    const name = m[1]!;
    let b = out.get(name);
    if (!b) out.set(name, (b = { name, remote: null, pushRemote: null, merge: [], rebase: "no" }));
    if (m[2] === "remote") b.remote = e.value;
    else if (m[2] === "pushremote") b.pushRemote = e.value;
    else if (m[2] === "merge") b.merge.push(...(e.value ?? "").split(" ").map((x) => x.replace(/^refs\/heads\//, "")));
    else {
      const mode = readRebase(e.value, (text) => ctx.error(`${e.value}: ${text}`));
      if (mode === null) ctx.warning(`unhandled branch.${name}.rebase=${e.value}; assuming 'true'`);
      b.rebase = mode ?? "no";
    }
  }
  return [...out.values()].sort((a, b) => (a.name < b.name ? -1 : 1));
}
