import type { Oid } from "../objects/hash.js";
import { MODE_TREE, type TreeEntry } from "../objects/tree.js";
import { S_IFMT } from "../platform/types.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { GitError } from "../util/errors.js";

const isTree = (e: TreeEntry): boolean => (e.mode & S_IFMT) === MODE_TREE;
const sortKey = (e: TreeEntry): BStr => (isTree(e) ? e.name + "/" : e.name);
/** Trees kept for the next commits, which have most of them as well. */
const KEEP = 4000;

/** Lists what differs between trees. */
export class ChangeLister {
  private readonly trees = new Map<Oid, TreeEntry[]>();
  private readonly ascii = new Map<Oid, boolean>();
  constructor(private readonly repo: Repository) {}

  private read(oid: Oid | null): TreeEntry[] {
    if (oid === null) return [];
    let t = this.trees.get(oid);
    if (!t) {
      if (this.trees.size > KEEP) this.trees.clear();
      this.trees.set(oid, (t = this.repo.tree(oid)));
    }
    return t;
  }

  /** Changed files and all directories they are in. Stops soon after there are more than `limit`. */
  between(a: Oid | null, b: Oid, limit: number): Set<BStr> {
    const out = new Set<BStr>();
    const walk = (x: Oid | null, y: Oid | null, dir: BStr): boolean => {
      const l = this.read(x);
      const r = this.read(y);
      let any = false;
      const below = (e: TreeEntry, from: Oid | null, to: Oid | null): void => {
        const path = dir + e.name;
        if (!walk(from, to, path + "/")) return;
        out.add(path);
        any = true;
      };
      for (let i = 0, j = 0; (i < l.length || j < r.length) && out.size <= limit; ) {
        const p = l[i];
        const q = r[j];
        if (p && q && p.name === q.name && isTree(p) === isTree(q)) {
          i++;
          j++;
          if (p.oid === q.oid && p.mode === q.mode) continue;
          if (isTree(p)) {
            if (p.oid !== q.oid) below(p, p.oid, q.oid);
            continue;
          }
          out.add(dir + p.name);
          any = true;
          continue;
        }
        const old = p !== undefined && (!q || sortKey(p) < sortKey(q));
        const e = (old ? p : q)!;
        if (old) i++;
        else j++;
        if (isTree(e)) below(e, old ? e.oid : null, old ? null : e.oid);
        else {
          out.add(dir + e.name);
          any = true;
        }
      }
      return any;
    };
    if (a !== b) walk(a, b, "");
    return out;
  }

  /** Whether no name in a tree has bytes from 0x80 on, which the two versions of filters hash differently. */
  plain(tree: Oid): boolean {
    const known = this.ascii.get(tree);
    if (known !== undefined) return known;
    const yes = this.read(tree).every((e) => !/[\x80-\xff]/.test(e.name) && (!isTree(e) || this.plain(e.oid)));
    this.ascii.set(tree, yes);
    return yes;
  }
}

/** A commit whose tree is missing is reported by its own name. */
export function treeProblem(e: unknown, commit: Oid): unknown {
  return e instanceof GitError && e.code === "OBJECT_NOT_FOUND" ? new GitError("OBJECT_NOT_FOUND", `unable to read tree (${commit})`) : e;
}
