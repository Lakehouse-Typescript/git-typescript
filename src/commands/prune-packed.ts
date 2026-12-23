import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import { prunePackedObjects } from "../packs/prune.js";
import { fatal } from "../util/errors.js";

const USAGE = "git prune-packed [-n | --dry-run] [-q | --quiet]";

export function prunePacked(c: Invocation): number {
  const { ctx, repo } = c;
  let dryRun = false;
  let quiet = !ctx.stderr.isTTY;
  const o = new Options(ctx, [USAGE]);
  o.bool("n,dry-run", "dry run", (v) => (dryRun = v)).bool("q,quiet", "be quiet", (v) => (quiet = v));
  const rest = o.parse(c.args);
  if (rest.length > 0) throw o.usageFatal("too many arguments");
  prunePackedObjects(repo, { dryRun, quiet });
  return 0;
}
