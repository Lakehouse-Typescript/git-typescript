import type { Oid } from "../objects/hash.js";
import type { TreeEntry } from "../objects/tree.js";
import { isGitlink, S_IFDIR, S_IFMT } from "../platform/types.js";
import type { Repository } from "../repository.js";
import { walkCommits } from "../revision/graph.js";
import type { BStr } from "../util/bytes.js";
import { submodulesAt } from "./modules.js";

/** A submodule that some commits set to new commits of its own. */
export interface ChangedSubmodule {
  name: BStr;
  path: BStr;
  /** The superproject commit that mentions it, the newest one. */
  commit: Oid;
  /** The commits it was set to. */
  oids: Set<Oid>;
}

/** Submodules that the commits between `include` and `exclude` change, by name. */
export function changedSubmodules(repo: Repository, include: readonly Oid[], exclude: readonly Oid[]): Map<BStr, ChangedSubmodule> {
  const found = new Map<BStr, ChangedSubmodule>();
  const commits = (oids: readonly Oid[]): Oid[] => oids.flatMap((x) => repo.peelTo(x, "commit") ?? []);
  for (const c of walkCommits(repo, { include: commits(include), exclude: commits(exclude) })) {
    const parents = c.parents.map((p) => repo.node(p).tree);
    for (const { path, oid } of newGitlinks(repo, c.tree, parents)) {
      const known = submodulesAt(repo, c.oid).byPath(path);
      const name = known?.name ?? path;
      let s = found.get(name);
      if (!s) found.set(name, (s = { name, path, commit: c.oid, oids: new Set() }));
      s.oids.add(oid);
    }
  }
  return new Map([...found].sort(([a], [b]) => (a < b ? -1 : 1)));
}

/** Gitlinks of a tree that none of the older trees has like this. */
export function* newGitlinks(repo: Repository, tree: Oid, older: readonly Oid[], prefix: BStr = ""): Generator<{ path: BStr; oid: Oid }> {
  if (older.includes(tree)) return;
  const before = older.map((t) => new Map(repo.tree(t).map((e): [BStr, TreeEntry] => [e.name, e])));
  for (const e of repo.tree(tree)) {
    const old = before.map((m) => m.get(e.name));
    if (old.some((x) => x?.oid === e.oid)) continue;
    const path = prefix + e.name;
    if (isGitlink(e.mode)) yield { path, oid: e.oid };
    else if ((e.mode & S_IFMT) === S_IFDIR) {
      yield* newGitlinks(repo, e.oid, old.flatMap((x) => (x && (x.mode & S_IFMT) === S_IFDIR ? [x.oid] : [])), path + "/");
    }
  }
}
