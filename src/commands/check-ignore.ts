import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import type { Index } from "../index/index.js";
import { isDir } from "../platform/types.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { quotePath } from "../util/quote.js";
import { Ignore, type IgnorePattern } from "../worktree/ignore.js";
import { Pathspec } from "../worktree/pathspec.js";
import { refuseDetours } from "../worktree/stage.js";
import { WorkTree } from "../worktree/worktree.js";
import { inputPaths } from "./check-attr.js";

export function checkIgnore(c: Invocation): number {
  const { ctx } = c;
  let quiet = false;
  let verbose = false;
  let stdin = false;
  let nul = false;
  let others = false;
  let useIndex = true;
  const paths = new Options(ctx, ["git check-ignore [<options>] <pathname>...", "git check-ignore [<options>] --stdin"])
    .bool("q,quiet", "suppress progress reporting", (v) => (quiet = v))
    .bool("v,verbose", "be verbose", (v) => (verbose = v))
    .group("")
    .bool("stdin", "read file names from stdin", (v) => (stdin = v))
    .flag("z", "terminate input and output records by a NUL character", () => (nul = true))
    .bool("n,non-matching", "show non-matching input paths", (v) => (others = v))
    .bool("no-index", "ignore index when checking", (v) => (useIndex = !v))
    .parse(c.args);
  const { repo } = c;
  repo.requireWorkTree();
  if (stdin && paths.length) throw fatal("cannot specify pathnames with --stdin");
  if (!stdin && nul) throw fatal("-z only makes sense with --stdin");
  if (!stdin && !paths.length) throw fatal("no path specified");
  if (quiet && paths.length > 1) throw fatal("--quiet is only valid with a single pathname");
  if (quiet && verbose) throw fatal("cannot have both --quiet and --verbose");
  if (others && !verbose) throw fatal("--non-matching is only valid with --verbose");

  const ix = repo.readIndex();
  const wt = new WorkTree(repo, () => ix);
  const ignore = new Ignore(repo, { standard: true, index: () => ix });
  const quoteHigh = repo.config.bool("core.quotepath", true);
  const text = (s: BStr): BStr => (nul ? s : quotePath(s, quoteHigh));

  /** Report the paths, and count those that a pattern decides about. */
  const check = (args: BStr[]): number => {
    const spec = Pathspec.parse(repo, args, { reject: ["literal", "glob", "icase", "exclude", "attr"] });
    refuseDetours(ix, wt, spec);
    const tracked = useIndex ? trackedItems(ix, spec) : new Set<number>();
    let count = 0;
    for (const [i, it] of spec.items.entries()) {
      let rule: IgnorePattern | null = null;
      const path = it.match.endsWith("/") ? it.match.slice(0, -1) : it.match;
      if (path !== "" && !tracked.has(i)) rule = ignore.match(path, it.dirOnly || isDir(wt.lstat(path)?.mode ?? 0));
      if (!verbose && rule?.negative) rule = null;
      if (rule) count++;
      if (quiet || (!rule && !others)) continue;
      const [end, sep, tab] = nul ? ["\0", "\0", "\0"] : ["\n", ":", "\t"];
      const about = rule ? `${text(rule.source)}${sep}${rule.line}${sep}${rule.original}` : `${sep}${sep}`;
      ctx.out(`${verbose ? about + tab : ""}${text(it.original)}${end}`);
    }
    return count;
  };
  let count = 0;
  if (stdin) {
    for (const line of inputPaths(ctx, nul)) {
      count += check([line]);
      ctx.stdout.flush();
    }
  }
  else count = check(paths);
  return count ? 0 : 1;
}

/** Numbers of the items that match something in the index. */
function trackedItems(ix: Index, spec: Pathspec): Set<number> {
  const found = new Set<number>();
  if (spec.items.some((it) => !it.plain)) for (const e of ix.rowsFor(spec)) spec.selects(e, found);
  else {
    for (const [i, it] of spec.items.entries()) {
      const path = it.match.endsWith("/") ? it.match.slice(0, -1) : it.match;
      if (path === "" ? ix.rows.length : ix.has(path) || ix.hasDir(path)) found.add(i);
    }
  }
  return found;
}
