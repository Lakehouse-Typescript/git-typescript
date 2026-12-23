import type { Oid } from "../objects/hash.js";
import { MODE_TREE } from "../objects/tree.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { RevisionQuery } from "./rev-list.js";

/** Where a blob shows up first, going forward from the start of history to HEAD. */
export function firstAppearance(repo: Repository, blob: Oid): { commit: Oid; path: BStr } | null {
  const seen = new Set<Oid>();
  const find = (tree: Oid, dir: BStr): BStr | null => {
    if (seen.has(tree)) return null;
    seen.add(tree);
    for (const e of repo.tree(tree)) {
      if (e.oid === blob) return dir + e.name;
      const inner = e.mode === MODE_TREE ? find(e.oid, `${dir}${e.name}/`) : null;
      if (inner !== null) return inner;
    }
    return null;
  };
  for (const w of RevisionQuery.parse(repo, ["--reverse", "HEAD"]).walk()) {
    const path = find(w.tree, "");
    if (path !== null) return { commit: w.oid, path };
  }
  return null;
}
