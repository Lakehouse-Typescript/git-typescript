import type { Oid } from "../objects/hash.js";
import type { TreeEntry } from "../objects/tree.js";
import { S_IFDIR, S_IFMT } from "../platform/types.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";

/** Looks for the same paths in one tree after the other. Neighbours in history share most of theirs, so it pays to remember. */
export class TreeLookup {
  private readonly found = new Map<string, TreeEntry | null>();

  constructor(private readonly repo: Repository) {}

  private entry(tree: Oid, name: BStr): TreeEntry | null {
    const key = `${tree}/${name}`;
    let e = this.found.get(key);
    if (e === undefined) {
      if (this.found.size > 5000) this.found.clear();
      this.found.set(key, (e = this.repo.entry(tree, name)));
    }
    return e;
  }

  /** What a tree has at a path. */
  at(tree: Oid, path: BStr): TreeEntry | null {
    return this.both(path, null, tree).now;
  }

  /** What two trees have at a path; looks no further than the first directory that is the same. */
  both(path: BStr, from: Oid | null, to: Oid): { old: TreeEntry | null; now: TreeEntry | null } {
    const parts = path.split("/");
    let [a, b]: (Oid | null)[] = [from, to];
    for (let i = 0; ; i++) {
      const old = a === null ? null : this.entry(a, parts[i]!);
      const now = b === null ? null : this.entry(b, parts[i]!);
      if (i === parts.length - 1 || (old?.oid === now?.oid && old?.mode === now?.mode)) return { old, now };
      [a, b] = [inside(old), inside(now)];
    }
  }
}

const inside = (e: TreeEntry | null): Oid | null => (e && (e.mode & S_IFMT) === S_IFDIR ? e.oid : null);
