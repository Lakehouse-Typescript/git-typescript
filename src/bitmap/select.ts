import type { Oid } from "../objects/hash.js";
import type { CommitNode } from "../repository.js";

/** Up to here every window has the same size. */
const NEAR = 20000;
export const WINDOW = 100;
const MAX_WINDOW = 5000;

/** How many commits to pass over before the next one that gets a bitmap: few among the newest, more further back. */
function gap(i: number): number {
  if (i <= WINDOW) return 0;
  if (i <= NEAR) return Math.min(i - WINDOW, WINDOW);
  return Math.max(Math.min(i - NEAR, MAX_WINDOW), WINDOW);
}

/**
 * The commits that get a bitmap, newest first. Out of every window one is taken:
 * a preferred one, else a merge, else the last.
 */
export function selectCommits(candidates: readonly CommitNode[], preferred: (oid: Oid) => boolean, onProgress: (n: number) => void = () => {}): CommitNode[] {
  // Of those with the same date the last one comes first.
  const list = [...candidates].reverse().sort((a, b) => b.date - a.date);
  if (list.length < WINDOW) return list;
  const out: CommitNode[] = [];
  for (let i = 0; ; ) {
    const last = i + gap(i);
    onProgress(i);
    if (last >= list.length) return out;
    let pick = list[last]!;
    for (let k = i; k <= last; k++) {
      const c = list[k]!;
      if (preferred(c.oid)) {
        pick = c;
        break;
      }
      if (c.parents.length > 1) pick = c;
    }
    out.push(pick);
    i = last + 1;
  }
}
