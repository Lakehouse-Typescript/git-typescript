import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { S_IFGITLINK, S_IFMT } from "../platform/types.js";
import { MODE_TREE, type TreeEntry } from "../objects/tree.js";
import type { BStr } from "../util/bytes.js";
import type { Pathspec } from "../worktree/pathspec.js";
import { TreeLookup } from "./tree-lookup.js";

/** How two trees compare below the paths of interest. */
export type TreeChange = "same" | "added" | "different";

const isTree = (e: TreeEntry): boolean => (e.mode & S_IFMT) === MODE_TREE;
const sortKey = (e: TreeEntry): BStr => (isTree(e) ? e.name + "/" : e.name);

/** Answers whether commits changed the paths a history walk is limited to. */
export class TreeComparer {
  private readonly trees = new Map<Oid, TreeEntry[]>();
  private readonly lookup: TreeLookup;
  /** Paths without any wildcard, which can be looked at directly. */
  private readonly named: readonly BStr[] | null;

  constructor(
    readonly repo: Repository,
    readonly paths: Pathspec,
  ) {
    this.lookup = new TreeLookup(repo);
    this.named = paths.plainPaths();
  }

  /** Whether nothing has changed at any of the named paths. Cheap, and most commits of a long history get by with it. */
  private untouched(a: Oid, b: Oid): boolean {
    if (!this.named) return false;
    return this.named.every((p) => {
      const { old, now } = this.lookup.both(p, a, b);
      return old?.oid === now?.oid && old?.mode === now?.mode;
    });
  }

  private read(oid: Oid): TreeEntry[] {
    let t = this.trees.get(oid);
    if (!t) {
      // Neighbours in history share most trees; a small cache catches them.
      if (this.trees.size > 2000) this.trees.clear();
      this.trees.set(oid, (t = this.repo.tree(oid)));
    }
    return t;
  }

  /** What happened from `a` to `b`: nothing, only new files, or anything else. */
  compare(a: Oid, b: Oid): TreeChange {
    if (a === b || this.untouched(a, b)) return "same";
    let added = false;
    const walk = (x: Oid | null, y: Oid | null, dir: BStr): boolean => {
      const l = x === null ? [] : this.read(x);
      const r = y === null ? [] : this.read(y);
      let i = 0;
      let j = 0;
      while (i < l.length || j < r.length) {
        const p = l[i];
        const q = r[j];
        if (p && q && p.name === q.name && isTree(p) === isTree(q)) {
          i++;
          j++;
          if (p.oid === q.oid && p.mode === q.mode) continue;
          const path = dir + p.name;
          if (isTree(p)) {
            if (p.oid !== q.oid && this.enter(path) && walk(p.oid, q.oid, path + "/")) return true;
          } else if (this.wanted(path, q)) return true;
          continue;
        }
        const old = p && (!q || sortKey(p) < sortKey(q));
        const e = (old ? p : q)!;
        if (old) i++;
        else j++;
        const path = dir + e.name;
        if (isTree(e)) {
          if (this.enter(path) && walk(old ? e.oid : null, old ? null : e.oid, path + "/")) return true;
        } else if (this.wanted(path, e)) {
          if (old) return true;
          added = true;
        }
      }
      return false;
    };
    if (walk(a, b, "")) return "different";
    return added ? "added" : "same";
  }

  private enter(path: BStr): boolean {
    return this.paths.empty || this.paths.mayContain(path) || this.paths.matches(path, true);
  }
  private wanted(path: BStr, e: TreeEntry): boolean {
    return this.paths.matches(path, (e.mode & S_IFMT) === S_IFGITLINK);
  }

  /** Whether nothing of interest is in the tree. */
  empty(tree: Oid): boolean {
    return this.compare(this.repo.algo.emptyTree, tree) === "same";
  }
}
