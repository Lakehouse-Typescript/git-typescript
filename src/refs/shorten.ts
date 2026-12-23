import type { BStr } from "../util/bytes.js";
import { LOOKUP_RULES } from "./names.js";
import type { RefStore } from "./store.js";

const PREFIXES: readonly (readonly [BStr, BStr])[] = [
  ["refs/", ""],
  ["refs/tags/", ""],
  ["refs/heads/", ""],
  ["refs/remotes/", ""],
  ["refs/remotes/", "/HEAD"],
];

/** Finds the shortest names that still lead back to the same ref. */
export class RefShortener {
  private asked = 0;
  private all: Set<BStr> | null = null;

  constructor(
    private readonly refs: RefStore,
    /** Avoid names that match several refs, not only those that find another one first. */
    private readonly strict = true,
  ) {}

  private exists(name: BStr): boolean {
    if (!name.startsWith("refs/")) return this.refs.exists(name);
    // One lookup at a time is cheaper for a few names, a full list for many.
    if (!this.all && ++this.asked > 100) this.all = new Set(this.refs.list("").map((r) => r.name));
    return this.all ? this.all.has(name) : this.refs.exists(name);
  }

  shorten(name: BStr): BStr {
    if (!name.startsWith("refs/")) return name;
    for (let rule = PREFIXES.length; rule > 0; rule--) {
      const [head, tail] = PREFIXES[rule - 1]!;
      if (!name.startsWith(head) || !name.endsWith(tail) || name.length <= head.length + tail.length) continue;
      const short = name.slice(head.length, name.length - tail.length);
      const last = this.strict ? LOOKUP_RULES.length : rule;
      let taken = false;
      for (let i = 0; i < last && !taken; i++) if (i !== rule) taken = this.exists(LOOKUP_RULES[i]!(short));
      if (!taken) return short;
    }
    return name;
  }
}
