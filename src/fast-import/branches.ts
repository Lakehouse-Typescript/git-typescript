import type { Oid } from "../objects/hash.js";
import type { BStr } from "../util/bytes.js";
import type { WorkingTree } from "./tree.js";

export class Branch {
  /** Its newest commit, null for a branch without one. */
  commit: Oid | null = null;
  /** The tree of that commit. */
  tree: Oid | null = null;
  /** Files, while the branch is being worked on. */
  files: WorkingTree | null = null;
  /** The ref is to go away. */
  gone = false;
  /** Directory levels of the notes in here, for a branch of notes. */
  fanout = 0;
  /** Counter of commits at the time of the last one. */
  clock = 0;
  /** The pack that holds the last commit. */
  pack: number | null = null;

  constructor(readonly name: BStr) {}
}

/** All branches of the stream. Only a few of them keep their files in memory. */
export class Branches {
  private readonly all = new Map<BStr, Branch>();
  /** Those that may have files, the one that was read last first. */
  readonly active: Branch[] = [];
  loads = 0;
  clock = 0;

  constructor(
    readonly limit: () => number,
    private readonly load: (b: Branch) => WorkingTree,
  ) {}

  find(name: BStr): Branch | null {
    return this.all.get(name) ?? null;
  }
  add(b: Branch): Branch {
    this.all.set(b.name, b);
    return b;
  }
  [Symbol.iterator](): IterableIterator<Branch> {
    return this.all.values();
  }
  get size(): number {
    return this.all.size;
  }

  /** The files of a branch, for a new commit. */
  open(b: Branch): WorkingTree {
    if (b.files) return b.files;
    while (this.active.length > 0 && this.active.length >= this.limit()) this.close(this.active.reduce((x, y) => (y.clock < x.clock ? y : x)));
    if (!this.active.includes(b)) this.active.unshift(b);
    this.loads++;
    return (b.files = this.load(b));
  }

  /** Forget the files of a branch; they can be read again. */
  close(b: Branch): void {
    const at = this.active.indexOf(b);
    if (at >= 0) this.active.splice(at, 1);
    b.files = null;
  }
}
