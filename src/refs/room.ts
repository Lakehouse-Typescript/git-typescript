import { cmp, type BStr } from "../util/bytes.js";
import { GitError } from "../util/errors.js";
import type { RefBackend } from "./backend.js";

/** Tells which new refs cannot exist: "a" and "a/b" exclude each other. */
export class NameRoom {
  private readonly names: BStr[];
  private readonly set: Set<BStr>;
  private readonly known = new Map<BStr, boolean>();
  constructor(
    private readonly backend: RefBackend,
    names: Iterable<BStr>,
    /** There are no refs yet. */
    private readonly fresh: boolean,
    /** A ref about to disappear, which is in nobody's way. */
    private readonly leaving?: BStr,
  ) {
    this.set = new Set(names);
    this.names = [...this.set].sort(cmp);
  }

  has(name: BStr): boolean {
    return this.set.has(name);
  }
  add(name: BStr): void {
    this.set.add(name);
    let i = this.below(name);
    if (this.names[i] !== name) this.names.splice(i, 0, name);
  }
  drop(name: BStr): void {
    this.set.delete(name);
  }

  /** First name in the list that is not before `name`. */
  private below(name: BStr): number {
    let lo = 0;
    let hi = this.names.length;
    while (lo < hi) {
      const m = (lo + hi) >>> 1;
      if (this.names[m]! < name) lo = m + 1;
      else hi = m;
    }
    return lo;
  }

  private exists(name: BStr): boolean {
    if (this.fresh || name === this.leaving) return false;
    let v = this.known.get(name);
    if (v === undefined) {
      try {
        v = this.backend.read(name) !== null;
      } catch (e) {
        if (!(e instanceof GitError)) throw e;
        v = true;
      }
      this.known.set(name, v);
    }
    return v;
  }

  /** Why no ref called `name` can be made, or null. */
  blocker(name: BStr): BStr | null {
    for (let at = name.indexOf("/"); at > 0; at = name.indexOf("/", at + 1)) {
      const up = name.slice(0, at);
      if (up === "refs") continue;
      if (this.exists(up)) return `'${up}' exists; cannot create '${name}'`;
      if (this.set.has(up)) return `cannot process '${name}' and '${up}' at the same time`;
    }
    const inside = name + "/";
    if (!this.fresh) {
      const first = this.backend.list(inside).find((r) => r.name !== this.leaving);
      if (first) return `'${first.name}' exists; cannot create '${name}'`;
    }
    for (let i = this.below(inside); i < this.names.length && this.names[i]!.startsWith(inside); i++) {
      if (this.set.has(this.names[i]!)) return `cannot process '${name}' and '${this.names[i]}' at the same time`;
    }
    return null;
  }
}
