import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import { DiffOptions } from "../diff/options.js";
import type { Oid } from "../objects/hash.js";
import { lastModified as findLastModified } from "../revision/last-modified.js";
import { RevisionQuery } from "../revision/rev-list.js";
import type { Entry } from "../revision/walk.js";
import type { BStr } from "../util/bytes.js";
import { quotePath } from "../util/quote.js";
import { Pathspec } from "../worktree/pathspec.js";

const USAGE = ["git last-modified [--recursive] [--show-trees] [--max-depth=<depth>] [-z]\n                  [<revision-range>] [[--] <pathspec>...]"];

/** The commits that are left when some are excluded. */
function reachable(query: RevisionQuery): Set<Oid> {
  let found: Entry[] = [];
  query.settings.limited = true;
  query.extraHooks = { collected: (list) => ((found = list), []) };
  for (const _ of query.walk());
  return new Set(found.map((e) => e.node.oid));
}

export function lastModified(c: Invocation): number {
  const { ctx, repo } = c;
  const diff = new DiffOptions(repo);
  let depth = 0;
  let trees = false;
  let nul = false;
  const p = new Options(ctx, USAGE)
    .bool("r,recursive", "recurse into subtrees", (v) => (depth = v ? -1 : 0))
    .bool("t,show-trees", "show tree entries when recursing into subtrees", (v) => (trees = v))
    .int("max-depth", "n", "maximum tree depth to recurse", (v) => (depth = v), { noNeg: true })
    .bool("z", "lines are separated with NUL character", (v) => (nul = v), { noNeg: true });
  const args = p.parse(c.args, { keepDashDash: true, keepUnknown: true });

  const query = RevisionQuery.parse(repo, args, {
    diff,
    fallback: "HEAD",
    objects: true,
    unknown: (all, i) => {
      throw p.usageError(`unknown last-modified argument: ${all[i]}`);
    },
  });
  const refuse = (message: BStr): number => {
    ctx.error(message);
    return 255;
  };
  const excluded = new Set(query.exclude.map((it) => it.oid));
  const [from, ...more] = query.include.filter((it) => !it.implied && !(it.side && excluded.has(it.oid)));
  if (more.length) return refuse("last-modified can only operate on one commit at a time");
  if (!from || excluded.has(from.oid) || query.walkReflogs) return 0;
  const tip = repo.peelTo(from.oid, "commit");
  if (tip === null) {
    const type = repo.odb.typeOf(from.oid);
    if (from.path !== undefined) ctx.error(`${from.path}: expected commit type, but the object dereferences to ${type} type`);
    return refuse(`revision argument '${from.name}' is a ${type}, not a commit-ish`);
  }

  // Of the diff options only the paths have a meaning here.
  const paths = new DiffOptions(repo);
  paths.pathspec = query.pathArgs.length ? Pathspec.parse(repo, query.pathArgs) : null;
  paths.recursive = true;
  paths.showTrees = trees;
  paths.maxDepth = depth < 0 ? null : depth;
  paths.finish();
  const { maxCount, maxCountOldest } = query.settings;
  const quoteHigh = repo.config.bool("core.quotepath", true);
  for (const m of findLastModified(repo, { tip, within: excluded.size ? reachable(query) : null, maxCount: maxCount < 0 ? maxCountOldest : maxCount, diff: paths })) {
    ctx.out(`${m.boundary ? "^" : ""}${m.oid}\t${nul ? `${m.path}\0` : `${quotePath(m.path, quoteHigh)}\n`}`);
  }
  return 0;
}
