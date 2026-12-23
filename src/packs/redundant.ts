import type { Oid } from "../objects/hash.js";
import type { Pack } from "../objects/pack.js";

export interface PackContents {
  pack: Pack;
  /** Objects that still speak for keeping the pack. */
  left: Set<Oid>;
  all: ReadonlySet<Oid>;
}

/**
 * The packs to keep so that nothing gets lost: those with objects of their own,
 * then again and again the one that has most of what is still missing.
 */
export function neededPacks(packs: readonly PackContents[]): PackContents[] {
  const holders = new Map<Oid, number>();
  for (const p of packs) for (const oid of p.left) holders.set(oid, (holders.get(oid) ?? 0) + 1);
  const keep = packs.filter((p) => [...p.left].some((oid) => holders.get(oid) === 1)).reverse();
  let rest = packs.filter((p) => !keep.includes(p)).reverse();
  rest.sort((a, b) => b.all.size - a.all.size);
  const missing = new Set(holders.keys());
  const take = (p: PackContents): void => {
    for (const oid of p.left) missing.delete(oid);
  };
  keep.forEach(take);
  while (missing.size > 0) {
    const counted = rest.map((p) => ({ p, n: [...p.left].filter((oid) => missing.has(oid)).length }));
    counted.sort((a, b) => b.n - a.n);
    const best = counted[0]!.p;
    take(best);
    keep.unshift(best);
    rest = counted.slice(1).map((x) => x.p);
  }
  return keep;
}

/** How many objects are in both, summed over all pairs. */
export function sharedObjects(packs: readonly PackContents[]): number {
  let n = 0;
  packs.forEach((a, i) => packs.slice(i + 1).forEach((b) => a.all.forEach((oid) => (n += b.all.has(oid) ? 1 : 0))));
  return n;
}
