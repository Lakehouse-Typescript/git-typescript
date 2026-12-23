import { diffTrees } from "../diff/compare.js";
import type { DiffOptions } from "../diff/options.js";
import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { CommitQueue, newestFirst } from "./graph.js";

export interface Modified {
  oid: Oid;
  path: BStr;
  /** The search ended there without finding a change. */
  boundary: boolean;
}

/** Where a string goes in a hash table (FNV-1). */
function hash(s: BStr): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h, 0x01000193) ^ s.charCodeAt(i);
  return h >>> 0;
}

/** Paths of a commit are listed in the order of a hash table with chains that grows by four. */
function inTableOrder(paths: readonly BStr[]): BStr[] {
  let table: { path: BStr; hash: number }[][] = Array.from({ length: 64 }, () => []);
  const put = (into: typeof table, e: { path: BStr; hash: number }): void => void into[e.hash % into.length]!.unshift(e);
  let n = 0;
  for (const path of paths) {
    put(table, { path, hash: hash(path) });
    if (++n <= Math.floor((table.length * 4) / 5)) continue;
    const larger: typeof table = Array.from({ length: table.length * 4 }, () => []);
    for (const chain of table) for (const e of chain) put(larger, e);
    table = larger;
  }
  return table.flat().map((e) => e.path);
}

export interface LastModifiedOptions {
  tip: Oid;
  /** Where the search may go, besides the tip; null for everywhere. */
  within: ReadonlySet<Oid> | null;
  /** Commits to look at; negative for no limit. */
  maxCount: number;
  /** Says which paths count, and how deep. */
  diff: DiffOptions;
}

/** Find for each path of a commit the one that changed it last. */
export function* lastModified(repo: Repository, o: LastModifiedOptions): Generator<Modified> {
  const { diff } = o;
  const changes = (from: Oid | null, to: Oid): Set<BStr> => new Set(diffTrees(repo, from, to, diff).map((p) => p.two.path));
  const tip = repo.node(o.tip);
  const all = [...changes(null, tip.tree)];
  const place = new Map(inTableOrder(all).map((path, i) => [path, i]));
  /** What each commit in the queue has to answer for. */
  const open = new Map<Oid, Set<BStr>>([[o.tip, new Set(all)]]);
  const missing = new Set(all);
  const queue = new CommitQueue((a, b) => b.generation - a.generation || newestFirst(a, b));
  queue.push(tip);

  let left = o.maxCount;
  for (let c = queue.pop(); c && missing.size; c = queue.pop()) {
    const mine = open.get(c.oid)!;
    open.delete(c.oid);
    if (left === 0 || (o.within && c !== tip && !o.within.has(c.oid))) {
      // Whatever is still the same there may have come from there.
      const changed = changes(c.tree, tip.tree);
      for (const path of all) if (missing.has(path) && !changed.has(path)) {
        missing.delete(path);
        yield { oid: c.oid, path, boundary: true };
      }
      continue;
    }
    if (left > 0) left--;
    for (const p of c.parents) {
      const parent = repo.node(p);
      const changed = changes(parent.tree, c.tree);
      let theirs = open.get(p);
      for (const path of mine) {
        if (changed.has(path)) continue;
        if (!theirs) {
          open.set(p, (theirs = new Set()));
          queue.push(parent);
        }
        theirs.add(path);
        mine.delete(path);
      }
      if (!mine.size) break;
    }
    for (const path of [...mine].sort((a, b) => place.get(a)! - place.get(b)!)) if (missing.delete(path)) yield { oid: c.oid, path, boundary: false };
  }
}
