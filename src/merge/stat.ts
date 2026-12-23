import { diffTrees } from "../diff/compare.js";
import { diffcore } from "../diff/diffcore.js";
import { DiffOptions } from "../diff/options.js";
import { showDiff } from "../diff/output.js";
import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";

export interface StatOptions {
  compact?: boolean;
  /** Without colors, renames=... and what else users may have configured. */
  plain?: boolean;
  /** Only the files at the top, without renames and summary. */
  brief?: boolean;
}

/** Show how much two commits or trees differ, the way merge and rebase tell what they changed. */
export function printStat(repo: Repository, from: Oid, to: Oid, o: StatOptions = {}): void {
  const d = new DiffOptions(repo);
  if (o.plain) d.fitTerminal = !o.brief;
  else d.loadUiConfig(repo.config);
  d.recursive = true;
  d.detectRename = o.brief ? "none" : "rename";
  d.addFormat("stat");
  if (o.compact) d.compactSummary = true;
  else if (!o.brief) d.addFormat("summary");
  d.finish();
  const tree = (oid: Oid): Oid => repo.peelTo(oid, "tree")!;
  const pairs = diffcore(diffTrees(repo, tree(from), tree(to), d), d);
  showDiff(o.brief ? pairs.filter((p) => !p.two.path.includes("/")) : pairs, d, { out: repo.ctx.stdout });
  repo.ctx.stdout.flush();
}
