import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { missingValue } from "../config/config.js";
import { parseTree } from "../objects/tree.js";
import { S_IFDIR, S_IFMT } from "../platform/types.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { posixRegExp, usesUtf8 } from "../util/regex.js";
import { unwrapTags } from "../revision/objects.js";
import { refRoots } from "./roots.js";

const MOST_GROUPS = 14;

/**
 * Groups of refs that are fetched on their own (`pack.island`). A delta may only
 * use a base that is in all the groups its own object is in, so that no fetch
 * has to undo it. Sets of groups are numbered, as few different ones occur.
 */
export class Islands {
  /** Bit sets by number; 0 is the empty one. */
  private readonly sets: bigint[] = [0n];
  private readonly numbers = new Map<bigint, number>([[0n, 0]]);
  private readonly joined = new Map<number, number>();
  private readonly marks = new Map<Oid, number>();
  /** Objects of the `pack.islandCore` group go first in the pack. */
  private core = 0n;
  count = 0;

  /** Read the configuration and mark the tips of refs. */
  constructor(readonly repo: Repository) {
    const { config } = repo;
    const entries = config.all("pack.island");
    const rules: { re: RegExp; pattern: BStr }[] = [];
    for (const e of entries) {
      if (e.value === null) throw missingValue(e);
      const pattern = "^" + e.value;
      try {
        rules.push({ re: posixRegExp(pattern, { extended: true, utf8: usesUtf8(repo.ctx.env) }), pattern });
      } catch {
        throw fatal(`failed to load island regex for 'pack.island': ${pattern}`, "CONFIG_INVALID");
      }
    }
    rules.reverse();
    const coreEntry = config.entry("pack.islandcore");
    if (coreEntry && coreEntry.value === null) throw missingValue(coreEntry);
    const tips = new Map<BStr, Oid[]>();
    for (const r of refRoots(repo)) {
      if (!r.name.startsWith("refs/")) continue;
      for (const { re } of rules) {
        const m = re.exec(r.name);
        if (!m) continue;
        if (m.length - 1 > MOST_GROUPS) repo.ctx.warning(`island regex from config has too many capture groups (max=${MOST_GROUPS})`);
        const name = m.slice(1, 1 + MOST_GROUPS).filter((g) => g !== undefined).join("-");
        const l = tips.get(name);
        if (l) l.push(r.oid);
        else tips.set(name, [r.oid]);
        break;
      }
    }
    // Groups with the same tips would always agree.
    const kinds = new Map<string, number>();
    for (const [name, oids] of tips) {
      const key = oids.sort().join();
      let bit = kinds.get(key);
      if (bit === undefined) {
        kinds.set(key, (bit = kinds.size));
        const one = this.number(1n << BigInt(bit));
        for (const oid of oids) this.markTip(oid, one);
      }
      if (name === coreEntry?.value) this.core = 1n << BigInt(bit);
    }
    this.count = kinds.size;
  }

  private number(set: bigint): number {
    let n = this.numbers.get(set);
    if (n === undefined) {
      n = this.sets.length;
      this.sets.push(set);
      this.numbers.set(set, n);
    }
    return n;
  }
  private join(a: number, b: number): number {
    if (a === b || b === 0) return a;
    if (a === 0) return b;
    const key = a < b ? a * 0x100000 + b : b * 0x100000 + a;
    let n = this.joined.get(key);
    if (n === undefined) this.joined.set(key, (n = this.number(this.sets[a]! | this.sets[b]!)));
    return n;
  }

  /** Returns whether that added anything. */
  private mark(oid: Oid, set: number): boolean {
    const had = this.marks.get(oid) ?? 0;
    const now = this.join(had, set);
    if (now === had) return false;
    this.marks.set(oid, now);
    return true;
  }
  private markTip(oid: Oid, set: number): void {
    const end = unwrapTags(this.repo, oid);
    for (const t of end.tags) this.mark(t.oid, set);
    this.mark(end.oid, set);
    if (end.type === "tree") this.spreadTree(end.oid);
  }

  /** Hand the marks of commits on to their parents and trees. `commits` must have children before parents. */
  spread(commits: Iterable<Oid>): void {
    const roots: Oid[] = [];
    for (const oid of commits) {
      const set = this.marks.get(oid);
      const n = set ? this.repo.tryNode(oid) : null;
      if (!set || !n) continue;
      for (const p of n.parents) this.mark(p, set);
      if (!this.marks.has(n.tree)) roots.push(n.tree);
      this.mark(n.tree, set);
    }
    for (const t of roots) this.spreadTree(t);
  }

  private spreadTree(root: Oid): void {
    const { odb, algo } = this.repo;
    const todo = [root];
    while (todo.length) {
      const oid = todo.pop()!;
      const set = this.marks.get(oid)!;
      if (this.finished.get(oid) === set) continue;
      this.finished.set(oid, set);
      const o = odb.tryRead(oid);
      if (o?.type !== "tree") continue;
      for (const e of parseTree(o.data, algo)) {
        if (this.mark(e.oid, set) && (e.mode & S_IFMT) === S_IFDIR) todo.push(e.oid);
      }
    }
  }
  /** Trees whose entries have the marks the tree had then. */
  private readonly finished = new Map<Oid, number>();

  /** Whether a delta from `oid` to `base` is as good as `oid` itself in every group. */
  allows(oid: Oid, base: Oid): boolean {
    const a = this.marks.get(oid) ?? 0;
    if (a === 0) return true;
    const b = this.marks.get(base) ?? 0;
    return a === b || (this.sets[a]! & ~this.sets[b]!) === 0n;
  }

  /** In how many groups an object is; the more, the better a base it makes. */
  weight(oid: Oid): number {
    const n = this.marks.get(oid) ?? 0;
    let w = this.weights[n];
    if (w === undefined) {
      w = 0;
      for (let s = this.sets[n]!; s !== 0n; s >>= 1n) if (s & 1n) w++;
      this.weights[n] = w;
    }
    return w;
  }
  private readonly weights: number[] = [];

  /** Whether the object belongs to the front part of the pack. */
  inCore(oid: Oid): boolean {
    return this.core !== 0n && (this.sets[this.marks.get(oid) ?? 0]! & this.core) !== 0n;
  }
  get hasCore(): boolean {
    return this.core !== 0n;
  }
}
