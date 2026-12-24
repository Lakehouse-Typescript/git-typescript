import { DeltaIndex, DeltaTarget } from "../objects/delta.js";
import type { ObjectDatabase } from "../objects/odb.js";
import type { Steps } from "../util/steps.js";
import type { PackItem } from "./plan.js";

export interface SearchOptions {
  window: number;
  depth: number;
  windowMemory?: number;
  allowBase?: (item: PackItem, base: PackItem) => boolean;
  /** Items with a higher value are looked at first, and so become bases of others. */
  rank?: (item: PackItem) => number;
  onProgress?: (done: number, total: number) => void;
  onError?: (message: string) => void;
}

interface Candidate {
  item: PackItem;
  data: Uint8Array | null;
  index: DeltaIndex | null;
}

/** Deltas are kept until they are written, as long as all of them together stay below this. */
const KEEP_DELTAS = 256 << 20;

/** How long a delta may get for an object of this size. Short objects gain little, because the name of the base has to be stored, too. */
const worth = (size: number, name: number): number => Math.max(size / 2 - name, 0.75 * size - 6 * name);

/** The contents of an object, from the copy that was picked if that one is sound. */
export function readItem(odb: ObjectDatabase, it: PackItem): Uint8Array {
  const { data } = odb.readAt(it.oid, it.pack, it.offset);
  // The size came from the header, which can be damaged as well.
  if (!it.reused) it.size = data.length;
  return data;
}

/**
 * Sort by type, name and falling size, then compare each object with the few
 * before it. Bases are mostly the bigger, newer version of the same file.
 */
export function* searchDeltas(odb: ObjectDatabase, wanted: readonly PackItem[], bases: readonly PackItem[], o: SearchOptions): Steps {
  // Sorting is stable: of equally long versions the newest comes first.
  const list = [...bases, ...wanted];
  const { rank } = o;
  list.sort(
    (a, b) => b.type - a.type || b.hash - a.hash || Number(b.outside) - Number(a.outside) || (rank ? rank(b) - rank(a) : 0) || b.size - a.size,
  );
  const win: Candidate[] = [];
  const memory = o.windowMemory ?? 0;
  let used = 0;
  let kept = 0;
  let done = 0;
  const load = (c: Candidate): Uint8Array => {
    if (!c.data) {
      c.data = readItem(odb, c.item);
      used += c.data.length;
    }
    return c.data;
  };
  // Long chains are slow to read and leave less room for those that follow.
  const weight = (depth: number): number => 1 + 8 * (depth / o.depth) ** 4;
  const evict = (): void => {
    const c = win.shift()!;
    if (c.data) used -= c.data.length;
    if (c.index) used -= c.index.bytes;
  };
  const trim = (): void => {
    while (win.length > o.window || (memory > 0 && used > memory && win.length > 1)) evict();
  };
  for (const target of list) {
    if (win.length > 0 && win[0]!.item.type !== target.type) while (win.length) evict();
    const self: Candidate = { item: target, data: null, index: null };
    yield;
    if (!target.outside) {
      o.onProgress?.(++done, wanted.length);
      let best: Candidate | null = null;
      let cost = worth(target.size, odb.algo.rawsz);
      let goal: DeltaTarget | null = null;
      for (let i = win.length - 1; i >= 0; i--) {
        const c = win[i]!;
        const src = c.item;
        if (target.settled && !src.outside && src.pack === target.pack) continue;
        const room = o.depth - src.depth - target.height;
        if (room <= 0) continue;
        // Just as short and with a shorter chain is better, too.
        const limit = Math.ceil(cost / weight(src.depth + 1 + target.height)) - 1;
        if (limit <= 0 || target.size - src.size > limit || target.size < src.size / 32) continue;
        if (o.allowBase && !o.allowBase(target, src)) continue;
        if (!c.index) {
          c.index = new DeltaIndex(load(c));
          used += c.index.bytes;
        }
        const d = c.index.encode((goal ??= new DeltaTarget(load(self))), limit);
        yield;
        if (!d) continue;
        best = c;
        cost = d.length * weight(src.depth + 1 + target.height);
        target.base = src;
        target.delta = d;
        target.deltaSize = d.length;
        target.depth = src.depth + 1;
      }
      if (best) {
        kept += target.delta!.length;
        if (kept > KEEP_DELTAS) {
          kept -= target.delta!.length;
          target.delta = null;
        }
        // What helped once is likely to help the next one too, and is tried first.
        win.splice(win.indexOf(best), 1);
        if (target.depth + target.height < o.depth) win.push(self);
        win.push(best);
        trim();
        continue;
      }
    }
    win.push(self);
    trim();
  }
}
