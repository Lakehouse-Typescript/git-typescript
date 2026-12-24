import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import type { Oid } from "../objects/hash.js";
import { promisedObjects } from "../objects/promised.js";
import { liveObjects, pruneLoose, pruneShallow, refusePrecious } from "../packs/prune.js";
import { revisions } from "../revision/parse.js";
import type { BStr } from "../util/bytes.js";
import { parseExpiry } from "../util/date.js";
import { fatal } from "../util/errors.js";

const USAGE = "git prune [-n] [-v] [--progress] [--expire <time>] [--] [<head>...]";

export function prune(c: Invocation): number {
  const { ctx } = c;
  let dryRun = false;
  let verbose = false;
  let progress: boolean | null = null;
  let excludePromisor = false;
  let expire = Infinity;
  const o = new Options(ctx, [USAGE]);
  o.bool("n,dry-run", "do not remove, show only", (v) => (dryRun = v));
  o.bool("v,verbose", "report pruned objects", (v) => (verbose = v));
  o.bool("progress", "show progress", (v) => (progress = v));
  o.str("expire", "expiry-date", "expire objects older than <time>", (v) => (expire = expiry(v)));
  o.bool("exclude-promisor-objects", "limit traversal to objects outside promisor packfiles", (v) => (excludePromisor = v));
  const rest = o.parse(c.args);
  const { repo } = c;
  refusePrecious(repo, "prune");
  repo.seeStored();
  const heads = rest.map((name): Oid => {
    const f = revisions(repo).find(name);
    if (!f) throw fatal(`unrecognized argument: ${name}`, "REVISION_NOT_FOUND");
    if (!repo.odb.has(f.oid)) throw fatal(`unable to parse object: ${f.oid}`, "NOT_FOUND");
    return f.oid;
  });
  if (excludePromisor) repo.odb.options.fetchMissing = undefined;
  let known: Set<Oid> | null = null;
  const live = (): Set<Oid> => {
    if (known) return known;
    const promised = excludePromisor ? promisedObjects(repo) : null;
    const skip = promised ? { skip: (oid: Oid) => promised.has(oid) } : {};
    return (known = liveObjects(repo, { heads, recent: expire, progress: progress ?? ctx.stderr.isTTY, ...skip }));
  };
  pruneLoose(repo, live, { dryRun, verbose, expire });
  if (repo.shallow.size) pruneShallow(repo, (oid) => live().has(oid), dryRun);
  return 0;

  function expiry(v: BStr | null): number {
    if (v === null) return 0;
    const t = parseExpiry(v, ctx.clock);
    if (t === null) throw fatal(`malformed expiration date '${v}'`);
    return t;
  }
}
