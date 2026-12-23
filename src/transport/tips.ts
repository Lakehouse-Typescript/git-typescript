import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { revisions } from "../revision/parse.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { wildmatch } from "../util/wildmatch.js";

/** The objects that values of --negotiation-restrict or --negotiation-include stand for: revisions, and patterns for refs. */
export function negotiationTips(repo: Repository, values: readonly BStr[], what: "restrict" | "include"): Oid[] {
  const out = new Set<Oid>();
  for (const v of values) {
    if (!/[*?[]/.test(v)) {
      const oid = revisions(repo).find(v)?.oid;
      if (oid === undefined) continue;
      if (!repo.odb.has(oid)) throw fatal(`the object ${oid} does not exist`, "NOT_FOUND");
      if (what === "include" && repo.peelTo(oid, "commit") === null) repo.ctx.error(`object ${oid} is a ${repo.odb.typeOf(repo.peelTag(oid) ?? oid)}, not a commit`);
      else out.add(oid);
      continue;
    }
    const pattern = v.startsWith("refs/") ? v : `refs/${v}`;
    const found = repo.refs.list().filter((r) => r.oid !== null && wildmatch(pattern, r.name));
    if (!found.length) repo.ctx.warning(`ignoring --negotiation-${what}=${v} because it does not match any refs`);
    for (const r of found) out.add(r.oid!);
  }
  return [...out];
}
