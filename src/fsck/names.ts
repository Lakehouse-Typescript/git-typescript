import type { BStr } from "../util/bytes.js";

/** Name of the n-th parent (from 1) of a commit that has a name. */
export function parentName(name: BStr, n: number): BStr {
  if (n > 1) return `${name}^${n}`;
  const m = /^(.*)~(\d+)$/s.exec(name);
  if (m) return `${m[1]!}~${Number(m[2]) + 1}`;
  return name.endsWith("^") ? `${name.slice(0, -1)}~2` : `${name}^`;
}
