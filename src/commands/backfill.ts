import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import type { Context } from "../context.js";
import { DiffOptions } from "../diff/options.js";
import type { Oid } from "../objects/hash.js";
import type { FilterSpec } from "../revision/filter.js";
import { filterPaths, PathWalk, type PathWalkOptions } from "../revision/path-walk.js";
import { RevisionQuery } from "../revision/rev-list.js";
import { fatal } from "../util/errors.js";
import { readSparse } from "../worktree/sparse.js";

const USAGE = "git backfill [--min-batch-size=<n>] [--[no-]sparse] [--[no-]include-edges] [<revision-range>]";

/** Download the blobs a partial clone left out, file by file, so that the server can send deltas. */
export function backfill(c: Invocation): number {
  const { ctx } = c;
  let batch = 50000;
  let sparse: boolean | null = null;
  let edges = true;
  const o = new Options(ctx, [USAGE]);
  o.int("min-batch-size", "n", "Minimum number of objects to request at a time", (n) => (batch = n), { unsigned: true, noNeg: true });
  o.bool("sparse", "Restrict the missing objects to the current sparse-checkout", (v) => (sparse = v));
  o.bool("include-edges", "Include blobs from boundary commits in the backfill", (v) => (edges = v));
  const rest = o.parse(c.args, { keepDashDash: true, keepUnknown: true });
  const { repo } = c;

  const born = repo.refs.oid("HEAD") !== null;
  const q = new RevisionQuery(repo, { objects: true, diff: new DiffOptions(repo), own: (a) => a === "--quiet", ...(born ? { fallback: "HEAD" } : {}) });
  q.parse(rest);
  const walk: PathWalkOptions = { commits: false, trees: false, tags: false, aggressive: edges };
  if (q.objectFilter) refuse(ctx, q.objectFilter);
  if (sparse ?? repo.config.bool("core.sparsecheckout", false)) {
    walk.sparse = readSparse(repo);
    walk.sparseTrees = true;
    if (!walk.sparse) {
      ctx.error("problem loading sparse-checkout");
      return 255;
    }
  }
  if (q.objectFilter && !filterPaths(repo, q.objectFilter, walk)) return 255;

  let missing: Oid[] = [];
  const paths = new PathWalk(q, walk);
  for (const { oids } of paths.run()) {
    for (const oid of oids) if (!repo.odb.has(oid, true)) missing.push(oid);
    if (missing.length < batch) continue;
    repo.prefetch(missing);
    missing = [];
  }
  if (paths.failed) return 255;
  if (missing.length) repo.prefetch(missing);
  return 0;
}

/** Turn down filters that leave out more than whole paths. */
function refuse(ctx: Context, f: FilterSpec): void {
  const parts = f.kind === "combine" ? f.parts : [f];
  for (const p of parts) {
    if (p.kind !== "tree" || p.depth === 0) continue;
    ctx.error(`tree:${p.depth} filter not supported by the path-walk API`);
    throw fatal("cannot backfill with these filter options", "INVALID_ARGUMENT");
  }
  if (parts.some((p) => p.kind === "blob:limit" && p.limit > 0)) throw fatal("cannot backfill with blob size limits", "INVALID_ARGUMENT");
}
