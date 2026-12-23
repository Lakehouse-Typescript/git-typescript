import { canonMode, MODE_GITLINK, MODE_TREE, modeType, type TreeEntry } from "../objects/tree.js";
import type { Oid } from "../objects/hash.js";
import type { BStr } from "../util/bytes.js";
import { CacheTree } from "./cache-tree.js";
import { makeEntry, type IndexEntry } from "./entry.js";

/** A sparse index has a single row "dir/" with a tree for a directory that is not checked out. */
export const isFolded = (e: IndexEntry): boolean => e.mode === MODE_TREE;

function foldedRow(path: BStr, tree: Oid): IndexEntry {
  const row = makeEntry(path, MODE_TREE, tree);
  row.skipWorktree = true;
  return row;
}

/** Put the files back in place of their directories, except for those to `keep`, and bring the tree cache along. */
export function unfold(rows: readonly IndexEntry[], cache: CacheTree | null, read: (oid: Oid) => readonly TreeEntry[], keep: (dir: BStr) => boolean = () => false): IndexEntry[] {
  const out: IndexEntry[] = [];
  const fill = (tree: Oid, dir: BStr): CacheTree => {
    const node = new CacheTree();
    const from = out.length;
    if (keep(dir.slice(0, -1))) out.push(foldedRow(dir, tree));
    else for (const e of read(tree)) {
      if (modeType(e.mode) === "tree") node.children.set(e.name, fill(e.oid, `${dir}${e.name}/`));
      else {
        const file = makeEntry(dir + e.name, canonMode(e.mode), e.oid);
        file.skipWorktree = true;
        out.push(file);
      }
    }
    node.oid = tree;
    node.count = out.length - from;
    return node;
  };
  for (const r of rows) {
    if (isFolded(r)) {
      const node = fill(r.oid, r.path);
      cache?.graft(r.path.slice(0, -1), node, 1);
    } else out.push(r);
  }
  return out;
}

export interface FoldRules {
  /** How much of a directory is checked out. */
  wanted(dir: BStr): "all" | "some" | "none";
  /** The tree for rows [from, to) that make up a directory, or null when there is none. */
  tree(dir: BStr, from: number, to: number): Oid | null;
}

/** One row for every directory that is not wanted and has nothing special in it. */
export function fold(rows: readonly IndexEntry[], rules: FoldRules): { rows: IndexEntry[]; dirs: { dir: BStr; rows: number }[] } {
  const out: IndexEntry[] = [];
  const dirs: { dir: BStr; rows: number }[] = [];
  const plain = (e: IndexEntry): boolean => e.skipWorktree && e.stage === 0 && e.mode !== MODE_GITLINK;
  const walk = (from: number, to: number, above: BStr, outside: boolean): void => {
    for (let i = from; i < to; ) {
      const e = rows[i]!;
      const slash = e.path.indexOf("/", above.length);
      if (slash < 0 || slash === e.path.length - 1) {
        out.push(e);
        i++;
        continue;
      }
      const below = e.path.slice(0, slash + 1);
      const dir = e.path.slice(0, slash);
      let end = i + 1;
      while (end < to && rows[end]!.path.startsWith(below)) end++;
      const wanted = outside ? "none" : rules.wanted(dir);
      let tree: Oid | null = null;
      let pending = false;
      if (wanted === "none") {
        let all = true;
        for (let k = i; k < end; k++) {
          if (rows[k]!.intentToAdd) pending = true;
          else if (!plain(rows[k]!)) all = false;
        }
        if (all && !pending) tree = rules.tree(dir, i, end);
      }
      if (tree !== null) {
        out.push(foldedRow(below, tree));
        dirs.push({ dir, rows: end - i });
      } else if (wanted === "all" || pending) for (let k = i; k < end; k++) out.push(rows[k]!);
      else walk(i, end, below, wanted === "none");
      i = end;
    }
  };
  walk(0, rows.length, "", false);
  return { rows: out, dirs };
}
