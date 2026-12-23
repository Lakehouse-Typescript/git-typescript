import type { Oid } from "../objects/hash.js";
import { compareTreeEntries, encodeTree, type TreeEntry } from "../objects/tree.js";
import { S_IFDIR, S_IFMT } from "../platform/types.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";

const isTree = (e: TreeEntry): boolean => (e.mode & S_IFMT) === S_IFDIR;
/** How deep to look for the place where one tree belongs in the other. */
const DEPTH = 3;
/** Points for an entry with the same content, with other content, and for one that only one side has. */
const FILE = { same: 50, changed: -1, missing: -10 };
const DIRECTORY = { same: 200, changed: 0, missing: -200 };

/** How much two directories look like versions of one another. */
function likeness(repo: Repository, a: Oid, b: Oid): number {
  const left = new Map(repo.tree(a).map((e) => [e.name, e]));
  const points = (e: TreeEntry): typeof FILE => (isTree(e) ? DIRECTORY : FILE);
  let score = 0;
  for (const e of repo.tree(b)) {
    const f = left.get(e.name);
    if (f && isTree(f) === isTree(e)) {
      left.delete(e.name);
      score += f.oid === e.oid ? points(e).same : points(e).changed;
    } else score += points(e).missing;
  }
  for (const e of left.values()) score += points(e).missing;
  return score;
}

function* subdirectories(repo: Repository, tree: Oid, depth: number, base: BStr = ""): Generator<{ path: BStr; oid: Oid }> {
  if (depth === 0) return;
  for (const e of repo.tree(tree)) {
    if (!isTree(e)) continue;
    yield { path: base + e.name, oid: e.oid };
    yield* subdirectories(repo, e.oid, depth - 1, `${base}${e.name}/`);
  }
}

function subtreeAt(repo: Repository, tree: Oid, path: BStr): Oid | null {
  for (const part of path.split("/")) {
    const e = repo.tree(tree).find((x) => x.name === part);
    if (!e || !isTree(e)) return null;
    tree = e.oid;
  }
  return tree;
}

/** `tree` with the directory at `path` replaced by `sub`. */
function graft(repo: Repository, tree: Oid, path: BStr, sub: Oid): Oid {
  const at = path.indexOf("/");
  const name = at < 0 ? path : path.slice(0, at);
  const list = repo.tree(tree).map((e) => (e.name === name && isTree(e) ? { ...e, oid: at < 0 ? sub : graft(repo, e.oid, path.slice(at + 1), sub) } : e));
  return repo.odb.write("tree", encodeTree(list.sort(compareTreeEntries)));
}

/**
 * Bring `theirs` to the shape of `ours`, for merging a project that lives in a subdirectory:
 * put it into a directory of `ours`, or take one of its directories. `where` "" means to guess.
 */
export function shiftTree(repo: Repository, ours: Oid, theirs: Oid, where: BStr): Oid {
  let best = likeness(repo, ours, theirs);
  let result = (): Oid => theirs;
  const consider = (score: number, make: () => Oid): void => {
    if (score <= best) return;
    best = score;
    result = make;
  };
  if (where !== "") {
    const path = where.replace(/\/+$/, "");
    const inside = subtreeAt(repo, ours, path);
    const part = subtreeAt(repo, theirs, path);
    best = -Infinity;
    if (inside !== null) consider(likeness(repo, inside, theirs), () => graft(repo, ours, path, theirs));
    if (part !== null) consider(likeness(repo, ours, part), () => part);
  } else {
    for (const d of subdirectories(repo, ours, DEPTH)) consider(likeness(repo, d.oid, theirs), () => graft(repo, ours, d.path, theirs));
    for (const d of subdirectories(repo, theirs, DEPTH)) consider(likeness(repo, ours, d.oid), () => d.oid);
  }
  return result();
}
