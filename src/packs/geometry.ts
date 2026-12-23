import type { Oid } from "../objects/hash.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";

/** Keeping a few big packs and layers, each a good deal larger than the next. */

/**
 * How many of the smallest packs to put into one, so that afterwards each has at
 * least `factor` times as many objects as the one before. `packs` are in ascending order.
 */
export function joinCount(packs: readonly { count: number; path: BStr }[], factor: number): number {
  factor >>>= 0;
  const times = (n: number, i: number): number => {
    if (factor * n > 0xffffffff) throw fatal(`pack ${packs[i]!.path} too large to consider in geometric progression`);
    return factor * n;
  };
  let i = packs.length - 1;
  while (i > 0 && packs[i]!.count >= times(packs[i - 1]!.count, i - 1)) i--;
  if (i <= 0) return 0;
  let total = 0;
  for (let k = 0; k < i; k++) total += packs[k]!.count;
  while (i < packs.length && packs[i]!.count < times(total, i)) total += packs[i++]!.count;
  return i;
}

export interface Layer {
  checksum: Oid;
  /** Names of the .idx files. */
  packs: readonly BStr[];
  count: number;
}

export interface LayerPlan {
  /** For a new layer on top; empty when there is nothing to add. */
  packs: BStr[];
  /** Present layers that stay below it, in runs that become one each, the lowest first. */
  below: Layer[][];
  /** The largest layer below that went into the new one. */
  deepest: Layer | null;
}

/**
 * Which layers of a chain to put together, given packs that are not in it.
 * `size` counts the objects that make the new layer heavy, `gone` are packs that
 * are about to disappear. A layer is taken in once what lies on top of it has
 * at least one `factor`th of its objects.
 */
export function planLayers(chain: readonly Layer[], o: { packs: readonly BStr[]; size: number; gone: ReadonlySet<BStr>; factor: number }): LayerPlan {
  const rest = [...chain];
  const packs = [...o.packs];
  let { size } = o;
  let deepest: Layer | null = null;
  const absorbs = (n: number): boolean => rest.length > 0 && n >= Math.floor(rest.at(-1)!.count / o.factor);
  const take = (): Layer => {
    const l = rest.pop()!;
    size += l.count;
    return l;
  };
  if (rest.at(-1)?.packs.some((p) => o.gone.has(p))) packs.push(...take().packs.filter((p) => !o.gone.has(p)));
  while (packs.length > 0 && absorbs(size)) {
    deepest = take();
    packs.push(...deepest.packs);
  }
  const below: Layer[][] = [];
  while (rest.length > 0) {
    const run = [rest.pop()!];
    for (let n = run[0]!.count; absorbs(n); n += run[0]!.count) run.unshift(rest.pop()!);
    below.unshift(run);
  }
  return { packs, below, deepest };
}
