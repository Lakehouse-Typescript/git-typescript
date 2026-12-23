import type { BStr } from "../util/bytes.js";

/** Files that long-running filters promised to hand in later. */
export class LateFiles {
  /** Paths still waited for, by filter command. */
  readonly byFilter = new Map<BStr, Set<BStr>>();
  /** Set while collecting: nothing may be put off again. */
  collecting = false;

  add(filter: BStr, path: BStr): void {
    const paths = this.byFilter.get(filter);
    if (paths) paths.add(path);
    else this.byFilter.set(filter, new Set([path]));
  }
  get count(): number {
    let n = 0;
    for (const s of this.byFilter.values()) n += s.size;
    return n;
  }
}
