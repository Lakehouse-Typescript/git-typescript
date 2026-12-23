import type { Oid } from "../objects/hash.js";
import type { RefTransaction } from "../refs/transaction.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import type { FetchTable } from "./fetch-table.js";
import { complain } from "./fetch-update.js";
import { sourcesOf, type Refspec } from "./refspec.js";
import type { RemoteRef } from "./remote-refs.js";

export interface StaleRef {
  name: BStr;
  oid: Oid;
}

/** Refs of ours that `specs` would fill from refs which the server does not have any more. */
export function staleRefs(repo: Repository, specs: readonly Refspec[], theirs: readonly RemoteRef[]): StaleRef[] {
  // An object id is always there.
  const there = new Set([...theirs.map((r) => r.name), ...specs.flatMap((s) => (s.exact ? [s.src] : []))]);
  const out: StaleRef[] = [];
  for (const r of repo.refs.list()) {
    if (r.symref !== undefined || r.oid === null) continue;
    const sources = sourcesOf(specs, r.name);
    if (sources.length && !sources.some((s) => there.has(s))) out.push({ name: r.name, oid: r.oid });
  }
  return out;
}

/** Symbolic refs that lead nowhere without some others, and what they led to. */
export function danglingWithout(repo: Repository, gone: readonly StaleRef[]): { name: BStr; target: BStr }[] {
  const names = new Set(gone.map((r) => r.name));
  return repo.refs.list("", { broken: true }).flatMap((r) => (r.symref !== undefined && names.has(r.symref) ? [{ name: r.name, target: r.symref }] : []));
}

/** Delete our refs for what the server no longer has. False when some stayed. */
export function pruneRefs(repo: Repository, specs: readonly Refspec[], theirs: readonly RemoteRef[], table: FetchTable, o: { dryRun: boolean; transaction: RefTransaction | null; remote: BStr }): boolean {
  const stale = staleRefs(repo, specs, theirs);
  if (!stale.length) return true;
  const dangling = danglingWithout(repo, stale);
  let ok = true;
  if (!o.dryRun) {
    const t = o.transaction ?? repo.refs.transaction({ batch: true });
    for (const r of stale) t.delete(r.name, undefined, { message: "fetch: prune" });
    if (!o.transaction) {
      t.commit();
      ok = complain(repo, t.rejections, o.remote);
    }
  }
  for (const r of stale) table.deleted(r.name, r.oid);
  for (const d of dangling) table.note(o.dryRun ? `${d.name} will become dangling after ${d.target} is deleted` : `${d.name} has become dangling after ${d.target} was deleted`);
  return ok;
}
