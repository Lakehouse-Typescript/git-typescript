import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import type { Pathspec } from "../worktree/pathspec.js";
import type { BStr } from "../util/bytes.js";
import { MemoryOutput } from "../util/io.js";
import { diffTrees } from "./compare.js";
import { DiffOptions } from "./options.js";
import { prepareDiff, runDiff } from "./run.js";

/** All changes from one tree to another as text, without looking for renames. */
export function treePatch(repo: Repository, from: Oid | null, to: Oid | null, o: { context: number; binary: boolean; pathspec?: Pathspec | null }): BStr {
  const d = new DiffOptions(repo);
  const out = new MemoryOutput();
  d.loadBasicConfig(repo.config);
  Object.assign(d, o, { recursive: true, output: out, color: "never" });
  d.addFormat("patch");
  const cx = prepareDiff(repo, d, []);
  runDiff(diffTrees(repo, from, to, d), d, cx);
  return out.text();
}
