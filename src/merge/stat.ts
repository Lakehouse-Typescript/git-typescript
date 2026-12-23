import { diffTrees } from "../diff/compare.js";
import { diffcore } from "../diff/diffcore.js";
import { DiffOptions } from "../diff/options.js";
import { showDiff } from "../diff/output.js";
import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";

/** Show how much two commits or trees differ, the way merge and rebase tell what they changed. */
export function printStat(repo: Repository, from: Oid, to: Oid, o: { compact?: boolean; summary?: boolean } = {}): void {
  const d = new DiffOptions(repo);
  d.loadUiConfig(repo.config);
  d.recursive = true;
  d.addFormat("stat");
  if (o.compact) d.compactSummary = true;
  else if (o.summary !== false) d.addFormat("summary");
  d.detectRename = "rename";
  d.finish();
  const tree = (oid: Oid): Oid => repo.peelTo(oid, "tree")!;
  showDiff(diffcore(diffTrees(repo, tree(from), tree(to), d), d), d, { out: repo.ctx.stdout });
}
