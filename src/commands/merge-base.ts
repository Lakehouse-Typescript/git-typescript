import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { forkPoint } from "../revision/fork-point.js";
import { isAncestor, mergeBasesMany, octopusBases, reduceHeads } from "../revision/graph.js";
import { revisions } from "../revision/parse.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";

const USAGE = [
  "git merge-base [-a | --all] <commit> <commit>...",
  "git merge-base [-a | --all] --octopus <commit>...",
  "git merge-base --is-ancestor <commit> <commit>",
  "git merge-base --independent <commit>...",
  "git merge-base --fork-point <ref> [<commit>]",
];

type Mode = "octopus" | "independent" | "is-ancestor" | "fork-point";

export function mergeBase(c: Invocation): number {
  const { repo } = c;
  let all = false;
  let mode = null as Mode | null;
  const p = new Options(c.ctx, USAGE);
  const choose = (m: Mode, help: string): unknown => p.mode(m, help, () => (mode = m), { noNeg: true });
  p.bool("a,all", "output all common ancestors", (v) => (all = v));
  choose("octopus", "find ancestors for a single n-way merge");
  choose("independent", "list revs not reachable from others");
  choose("is-ancestor", "is the first one ancestor of the other?");
  choose("fork-point", "find where <commit> forked from reflog of <ref>");
  const args = p.parse(c.args);

  const show = (oids: readonly Oid[], many: boolean): number => {
    for (const oid of many ? oids : oids.slice(0, 1)) c.ctx.out(oid + "\n");
    return oids.length ? 0 : 1;
  };
  switch (mode) {
    case "is-ancestor": {
      if (args.length < 2) throw p.usageError();
      if (all) throw fatal("options '--is-ancestor' and '--all' cannot be used together", "USAGE");
      if (args.length !== 2) throw fatal("--is-ancestor takes exactly two commits", "USAGE");
      const [a, b] = args.map((x) => commit(repo, x));
      return isAncestor(repo, a!, b!) ? 0 : 1;
    }
    case "independent":
      if (all) throw fatal("options '--independent' and '--all' cannot be used together", "USAGE");
      return show(reduceHeads(repo, args.map((x) => commit(repo, x))), true);
    case "octopus":
      return show(octopusBases(repo, args.map((x) => commit(repo, x))), all);
    case "fork-point": {
      if (args.length < 1 || args.length > 2) throw p.usageError();
      const found = fork(repo, args[0]!, args[1] ?? "HEAD");
      return show(found === null ? [] : [found], true);
    }
    default: {
      if (args.length < 2) throw p.usageError();
      const [one, ...many] = args.map((x) => commit(repo, x));
      return show(mergeBasesMany(repo, one!, many), all);
    }
  }
}

function commit(repo: Repository, name: BStr): Oid {
  const oid = revisions(repo).find(name, { want: "committish" })?.oid;
  if (oid === undefined) throw fatal(`Not a valid object name ${name}`, "REVISION_NOT_FOUND");
  const found = revisions(repo).commitOf(oid);
  if (found !== null) return found;
  throw fatal(`Not a valid commit name ${name}`, "OBJECT_TYPE_MISMATCH");
}

function fork(repo: Repository, name: BStr, from: BStr): Oid | null {
  const ref = revisions(repo).findRef(name);
  if (!ref) throw fatal(`No such ref: '${name}'`, "REF_NOT_FOUND");
  if (ref.count > 1) throw fatal(`Ambiguous refname: '${name}'`, "REF_NOT_FOUND");
  const oid = revisions(repo).find(from, { want: "committish" })?.oid;
  if (oid === undefined) throw fatal(`Not a valid object name: '${from}'`, "REVISION_NOT_FOUND");
  const c = repo.peelTo(oid, "commit");
  if (c === null) return null;
  if (repo.odb.typeOf(ref.oid) !== "commit") repo.ctx.error(`Object ${ref.oid} not a commit`);
  return forkPoint(repo, ref.ref, c);
}
