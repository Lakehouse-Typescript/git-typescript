import { isNullOid, type Oid } from "../objects/hash.js";
import { isValidRefName } from "../refs/names.js";
import type { Repository } from "../repository.js";
import { CommitQueue, isAncestor } from "../revision/graph.js";
import { revisions } from "../revision/parse.js";
import type { BStr } from "../util/bytes.js";
import { ExitError } from "../util/errors.js";
import { findRefs, type PushStatus, type PushUpdate } from "./push-match.js";
import { trackingRef, type Refspec } from "./refspec.js";

/** What a ref of the server must point at for a forced push to go ahead. */
export interface Lease {
  /** null covers every ref. */
  ref: BStr | null;
  /** undefined means the value of the remote-tracking ref. */
  expect?: Oid | null;
}

/** Read the argument of --force-with-lease; `null` when it had none. */
export function parseLease(repo: Repository, arg: BStr | null): Lease {
  if (arg === null) return { ref: null };
  const colon = arg.indexOf(":");
  const ref = colon < 0 ? arg : arg.slice(0, colon);
  if (!isValidRefName(ref, { onelevel: true })) {
    repo.ctx.error(`'${ref}' is not a valid refname`);
    throw new ExitError(129);
  }
  if (colon < 0) return { ref };
  const value = arg.slice(colon + 1);
  if (value === "") return { ref, expect: null };
  const found = revisions(repo).find(value)?.oid;
  if (found) return { ref, expect: found };
  repo.ctx.error(`cannot parse expected object name '${value}'`);
  throw new ExitError(129);
}

export interface CheckOptions {
  leases: readonly Lease[];
  /** Also want what the remote-tracking ref has to be part of our work. */
  ifIncludes: boolean;
  /** Which remote-tracking ref stands for a ref of the server. */
  tracking: readonly Refspec[];
  canDelete: boolean;
}

/** Decide which updates may go ahead. */
export function checkPush(repo: Repository, updates: readonly PushUpdate[], o: CheckOptions): void {
  for (const u of updates) {
    const deletes = isNullOid(u.new);
    if (deletes && !o.canDelete) {
      u.status = "no-delete";
      continue;
    }
    if (!deletes && u.old === u.new) {
      u.status = "up-to-date";
      continue;
    }
    const lease = leaseOn(repo, u, o);
    if (lease !== undefined && lease !== "kept") {
      if (u.force) u.forced = true;
      else u.status = lease;
      continue;
    }
    const objection = fastForward(repo, u, deletes);
    if (lease !== undefined) u.lease = u.old;
    if (objection === null) continue;
    if (lease !== undefined || u.force) u.forced = true;
    else u.status = objection;
  }
}

/** undefined without a lease on this ref; "kept" when it holds. */
function leaseOn(repo: Repository, u: PushUpdate, o: CheckOptions): "stale" | "updated-since" | "kept" | undefined {
  const lease = o.leases.find((l) => l.ref !== null && findRefs([{ name: u.name }], l.ref).length > 0) ?? o.leases.find((l) => l.ref === null);
  if (!lease) return undefined;
  const { nullOid } = repo.algo;
  if (lease.expect !== undefined) return u.old === (lease.expect ?? nullOid) ? "kept" : "stale";
  const ref = trackingRef(o.tracking, u.name);
  const seen = ref === null ? null : repo.refs.oid(ref);
  if ((seen ?? nullOid) !== u.old) return "stale";
  return seen !== null && o.ifIncludes && !integrated(repo, u, seen) ? "updated-since" : "kept";
}

function fastForward(repo: Repository, u: PushUpdate, deletes: boolean): PushStatus | null {
  if (deletes || isNullOid(u.old)) return null;
  if (u.name.startsWith("refs/tags/")) return "already-exists";
  if (!repo.odb.has(u.old, true)) return "fetch-first";
  const from = repo.peelTo(u.old, "commit");
  const to = repo.peelTo(u.new, "commit");
  if (from === null || to === null) return "needs-force";
  return isAncestor(repo, from, to) ? null : "non-fast-forward";
}

/** Whether our branch of the same name has ever contained this commit. */
function integrated(repo: Repository, u: PushUpdate, seen: Oid): boolean {
  if (u.from === null) return true;
  const branch = repo.refs.resolve(u.name)?.name ?? null;
  const target = repo.peelTo(seen, "commit");
  if (target === null) return true;
  const since = repo.node(target).date;
  const tips = new Set<Oid>();
  const now = repo.peelTo(u.new, "commit");
  if (now !== null) tips.add(now);
  if (branch !== null) for (const e of repo.refs.reflog(branch)) tips.add(e.new);
  if (tips.has(target)) return true;
  const queue = new CommitQueue();
  const known = new Set<Oid>();
  const push = (oid: Oid): void => {
    if (known.has(oid)) return;
    known.add(oid);
    const c = repo.tryNode(oid);
    if (c && c.date >= since) queue.push(c);
  };
  for (const t of tips) push(t);
  for (let c = queue.pop(); c; c = queue.pop()) {
    if (c.oid === target) return true;
    for (const p of c.parents) push(p);
  }
  return false;
}
