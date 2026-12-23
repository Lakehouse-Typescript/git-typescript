import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { fatal } from "../util/errors.js";
import { walkCommits } from "../revision/graph.js";

/** Depth that means "everything there is". */
export const INFINITE_DEPTH = 0x7fffffff;

/** A stretch of history cut off somewhere. */
export interface Boundary {
  /** Commits sent without their parents. */
  cut: Oid[];
  /** Commits sent with their parents. */
  inside: Set<Oid>;
}

/** History down to `depth` commits, counting the heads as the first. */
export function cutAtDepth(repo: Repository, heads: Iterable<Oid>, depth: number): Boundary {
  const cut: Oid[] = [];
  const inside = new Set<Oid>();
  const seen = new Set<Oid>();
  let level: Oid[] = [...heads];
  for (let d = 1; level.length; d++) {
    const next: Oid[] = [];
    for (const oid of level) {
      if (seen.has(oid)) continue;
      seen.add(oid);
      const c = repo.tryNode(oid);
      if (!c) continue;
      if ((d >= depth && depth !== INFINITE_DEPTH) || repo.shallow.has(oid)) cut.push(oid);
      else {
        inside.add(oid);
        next.push(...c.parents);
      }
    }
    level = next;
  }
  return { cut, inside };
}

/** How deep the first of `wanted` is below the heads, themselves at depth 1; 0 when none is in their history. */
export function depthOf(repo: Repository, heads: Iterable<Oid>, wanted: ReadonlySet<Oid>): number {
  const seen = new Set<Oid>();
  let level: Oid[] = [...heads];
  for (let d = 1; level.length; d++) {
    const next: Oid[] = [];
    for (const oid of level) {
      if (seen.has(oid)) continue;
      seen.add(oid);
      if (wanted.has(oid)) return d;
      if (!repo.shallow.has(oid)) next.push(...(repo.tryNode(oid)?.parents ?? []));
    }
    level = next;
  }
  return 0;
}

/** History without what is older than `since` (seconds, or null) or reachable from `not`. */
export function cutByRule(repo: Repository, heads: readonly Oid[], since: number | null, not: readonly Oid[]): Boundary {
  const kept = new Map<Oid, readonly Oid[]>();
  const old = new Set<Oid>();
  for (const c of walkCommits(repo, { include: heads, exclude: not })) {
    if (since !== null && (c.date < since || old.has(c.oid))) {
      for (const p of c.parents) old.add(p);
    } else kept.set(c.oid, c.parents);
  }
  for (const o of old) kept.delete(o);
  if (!kept.size) throw fatal("no commits selected for shallow requests");
  const cut: Oid[] = [];
  const inside = new Set<Oid>();
  for (const [oid, parents] of kept) {
    if (repo.shallow.has(oid) || parents.some((p) => !kept.has(p))) cut.push(oid);
    else inside.add(oid);
  }
  return { cut, inside };
}
