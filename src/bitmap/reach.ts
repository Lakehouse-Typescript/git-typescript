import type { ObjectType, Oid } from "../objects/hash.js";
import { eachTreeEntry } from "../objects/tree.js";
import type { CommitNode, Repository } from "../repository.js";
import { CommitQueue } from "../revision/graph.js";
import { fatal } from "../util/errors.js";
import { Bits } from "./bits.js";
import type { BitSource } from "./source.js";

/** Trees whose contents are remembered while bitmaps are made. */
const KEPT_ENTRIES = 1 << 23;

/** An object that a bitmap would need is not in the pack. */
export class NotClosed extends Error {
  constructor(readonly oid: Oid) {
    super(oid);
  }
}

export interface ReachStats {
  selected: number;
  maximal: number;
  reused: number;
  walked: number;
  ancestors: number;
}

/** Works out what each of many commits leads to, as sets of bits. */
export class ReachBuilder {
  readonly stats: ReachStats = { selected: 0, maximal: 0, reused: 0, walked: 0, ancestors: 0 };
  private readonly children = new Map<number, Uint32Array>();
  private kept = 0;
  /** What `build` made, for the commits asked for. */
  readonly built = new Map<Oid, Bits>();

  constructor(
    private readonly repo: Repository,
    private readonly source: BitSource,
    /** Bitmaps made earlier, in terms of our bits. */
    private readonly earlier: (oid: Oid) => Bits | null = () => null,
    private readonly onBuilt: () => void = () => {},
  ) {}

  private bit(oid: Oid): number {
    const bit = this.source.find(oid);
    if (bit < 0) throw new NotClosed(oid);
    return bit;
  }

  /** Bitmaps of all `commits`. */
  build(commits: readonly CommitNode[]): void {
    const { stats, built: out } = this;
    const rest: CommitNode[] = [];
    for (const c of commits) {
      const had = this.earlier(c.oid);
      if (!had) {
        rest.push(c);
        continue;
      }
      out.set(c.oid, had);
      stats.reused++;
      this.onBuilt();
    }
    stats.selected = commits.length;
    const steps = this.steps(rest, out);
    stats.maximal = steps.length;
    // Bits of steps that nobody asked for go as soon as the last user is done.
    const users = new Map<Oid, number>();
    for (const s of steps) if (s.below) users.set(s.below, (users.get(s.below) ?? 0) + 1);
    const wanted = new Set(commits.map((c) => c.oid));
    for (const s of steps) {
      const below = s.below ? out.get(s.below)! : null;
      out.set(s.node.oid, this.fill(s.node, below ? below.clone() : new Bits(this.source.count), out));
      if (s.below) {
        const left = users.get(s.below)! - 1;
        users.set(s.below, left);
        if (left === 0 && !wanted.has(s.below)) out.delete(s.below);
      }
      if (wanted.has(s.node.oid)) this.onBuilt();
    }
  }

  /** Everything that several commits lead to together. */
  union(commits: readonly CommitNode[]): Bits {
    const bits = new Bits(this.source.count);
    for (const c of commits) {
      if (bits.has(this.bit(c.oid))) continue;
      const had = this.earlier(c.oid) ?? this.built.get(c.oid);
      if (had) bits.or(had);
      else this.fill(c, bits, this.built);
    }
    return bits;
  }

  /**
   * The commits to work on, the oldest first: those asked for, and those where the main
   * lines of several of them meet, so that no stretch of history is walked twice.
   */
  private steps(commits: readonly CommitNode[], ready: ReadonlyMap<Oid, Bits>): { node: CommitNode; below: Oid | null }[] {
    const { repo } = this;
    interface Line {
      node: CommitNode;
      users: Bits;
      waiting: number;
      full: boolean;
      /** The next step up; several where lines meet. */
      above: Set<Step>;
    }
    interface Step {
      node: CommitNode;
      below: Oid | null;
    }
    const lines = new Map<Oid, Line>();
    const main = (n: CommitNode): CommitNode | null => {
      const p = n.parents[0];
      return p === undefined || ready.has(p) ? null : repo.node(p, n.oid);
    };
    for (const c of commits) {
      for (let n: CommitNode | null = c; n && !lines.has(n.oid); n = main(n)) lines.set(n.oid, { node: n, users: new Bits(), waiting: 0, full: true, above: new Set() });
    }
    for (const l of lines.values()) {
      const p = l.node.parents[0];
      if (p !== undefined && lines.has(p)) lines.get(p)!.waiting++;
    }
    commits.forEach((c, i) => {
      lines.get(c.oid)!.users.set(i);
    });
    const steps: Step[] = [];
    const asked = new Set(commits.map((c) => c.oid));
    const todo = [...lines.values()].filter((l) => l.waiting === 0);
    for (let l = todo.pop(); l; l = todo.pop()) {
      if (asked.has(l.node.oid) || l.full === false) {
        const step: Step = { node: l.node, below: null };
        for (const a of l.above) a.below = l.node.oid;
        l.above = new Set([step]);
        steps.push(step);
      }
      const p = l.node.parents[0];
      if (p === undefined) continue;
      if (ready.has(p)) {
        for (const a of l.above) a.below = p;
        continue;
      }
      const down = lines.get(p)!;
      if (down.above.size === 0) {
        // One line so far: share its set of users.
        if (!asked.has(p)) down.users = l.users;
        else down.users = down.users.clone().or(l.users);
      } else if (!l.users.within(down.users)) {
        if (!down.users.within(l.users)) down.full = false;
        down.users = down.users.clone().or(l.users);
      }
      for (const a of l.above) down.above.add(a);
      if (--down.waiting === 0) todo.push(down);
    }
    return steps.reverse();
  }

  /** Add everything `from` leads to. */
  private fill(from: CommitNode, bits: Bits, done: ReadonlyMap<Oid, Bits>): Bits {
    const { repo, stats } = this;
    const queue = new CommitQueue();
    const trees: Oid[] = [];
    const enter = (n: CommitNode): void => {
      bits.set(this.bit(n.oid));
      trees.push(n.tree);
      queue.push(n);
      stats.walked++;
    };
    enter(from);
    for (let n = queue.pop(); n; n = queue.pop()) {
      for (const p of n.parents) {
        if (bits.has(this.bit(p))) continue;
        const ready = done.get(p) ?? this.earlier(p);
        if (ready) {
          bits.or(ready);
          stats.ancestors++;
        } else enter(repo.node(p, n.oid));
      }
    }
    for (const t of trees) this.addTree(this.bit(t), t, bits);
    return bits;
  }

  private addTree(bit: number, oid: Oid, bits: Bits): void {
    if (bits.has(bit)) return;
    bits.set(bit);
    for (const child of this.entriesOf(bit, oid)) {
      if (child & 1) this.addTree(child >>> 1, "", bits);
      else bits.set(child >>> 1);
    }
  }
  /** What a tree holds: bits times two, plus one for trees. */
  private entriesOf(bit: number, oid: Oid): Uint32Array {
    const had = this.children.get(bit);
    if (had) return had;
    const tree = oid === "" ? this.source.oid(bit) : oid;
    const got = this.repo.odb.tryRead(tree, false);
    if (!got || got.type !== "tree") throw fatal(`unable to load tree ${tree}`, "OBJECT_NOT_FOUND");
    const list: number[] = [];
    eachTreeEntry(got.data, this.repo.algo, tree, (type: ObjectType, child) => {
      if (type !== "commit") list.push(this.bit(child) * 2 + (type === "tree" ? 1 : 0));
    });
    const out = Uint32Array.from(list);
    this.kept += out.length;
    if (this.kept > KEPT_ENTRIES) {
      this.children.clear();
      this.kept = out.length;
    }
    this.children.set(bit, out);
    return out;
  }
}
