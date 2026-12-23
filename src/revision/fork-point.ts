import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { mergeBasesMany } from "./graph.js";

/**
 * Where a commit left the history of a ref, also when the ref was rewound since:
 * its reflog tells what it used to be. Null when that is not clear.
 */
export function forkPoint(repo: Repository, ref: BStr, commit: Oid): Oid | null {
  const past = new Set<Oid>();
  const add = (oid: Oid): void => {
    if (oid !== repo.algo.nullOid && repo.odb.typeOf(oid) === "commit") past.add(oid);
  };
  const log = repo.refs.hasReflog(ref) ? repo.refs.reflog(ref) : [];
  if (log.length) add(log[0]!.old);
  for (const e of log) add(e.new);
  if (!past.size) {
    const tip = repo.refs.oid(ref);
    if (tip !== null) add(tip);
  }
  const bases = past.size ? mergeBasesMany(repo, commit, [...past]) : [];
  return bases.length === 1 && past.has(bases[0]!) ? bases[0]! : null;
}
