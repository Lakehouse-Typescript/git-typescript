import { commitPatchId } from "../diff/patch-id.js";
import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { isAncestor, mergeBases, octopusBases } from "../revision/graph.js";
import { revisions } from "../revision/parse.js";
import { RevisionQuery } from "../revision/rev-list.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";

/** Tells which commit and which further patches a series builds on. */

const NO_UPSTREAM = `failed to get upstream, if you want to record base commit automatically,
please use git branch --set-upstream-to to track a remote branch.
Or you could specify base commit by --base=<base-commit-id> manually`;

/** `list` has the commits of the series. "" when "try" found nothing suitable. */
export function baseInfo(repo: Repository, wanted: BStr | "auto" | "try", list: readonly Oid[]): BStr {
  const base = wanted === "auto" || wanted === "try" ? upstreamBase(repo, list, wanted === "auto") : namedBase(repo, wanted);
  if (base === null) return "";
  const optional = wanted === "try";
  const common = octopusBases(repo, list);
  if (common.length !== 1 || !isAncestor(repo, base, common[0]!)) {
    if (optional) return "";
    throw fatal("base commit should be the ancestor of revision list");
  }
  if (list.includes(base)) {
    if (optional) return "";
    throw fatal("base commit shouldn't be in revision list");
  }
  const query = RevisionQuery.parse(repo, ["--topo-order", "--reverse", "--no-merges", ...list, `^${base}`]);
  const mine = new Set(list);
  let out = `base-commit: ${base}\n`;
  for (const w of query.walk()) if (!mine.has(w.oid)) out += `prerequisite-patch-id: ${commitPatchId(repo, w.oid)}\n`;
  return out;
}

function namedBase(repo: Repository, name: BStr): Oid {
  const commit = revisions(repo).tryCommit(name);
  if (!commit) throw fatal(`unknown commit ${name}`);
  return commit;
}

function upstreamBase(repo: Repository, list: readonly Oid[], must: boolean): Oid | null {
  const head = repo.headRef();
  const upstream = head?.startsWith("refs/heads/") ? revisions(repo).tryUpstream(head.slice(11)) : null;
  const tip = upstream && repo.refs.oid(upstream);
  if (!tip) {
    if (must) throw fatal(NO_UPSTREAM);
    return null;
  }
  const [base, ...more] = list.length ? mergeBases(repo, tip, octopusBases(repo, list)[0] ?? list[0]!) : [];
  if (base === undefined || more.length) {
    if (must) throw fatal("could not find exact merge base");
    return null;
  }
  return base;
}
