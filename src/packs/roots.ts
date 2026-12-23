import type { Oid } from "../objects/hash.js";
import type { ObjectType } from "../objects/hash.js";
import { CacheTree, Index } from "../index/index.js";
import type { RefStore } from "../refs/store.js";
import type { NamedObject } from "../revision/objects.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { readDirOrEmpty } from "../util/fsutil.js";
import { MODE_GITLINK } from "../objects/tree.js";

/** Everything in a repository, with all its work trees, that keeps objects alive. */

export interface Root extends NamedObject {
  name: BStr;
  type?: ObjectType;
}

const PER_WORKTREE = ["refs/bisect/", "refs/worktree/", "refs/rewritten/"];

/** Git directories of the main work tree and of those linked to it, the current one first. */
export function gitDirs(repo: Repository): BStr[] {
  const out = [repo.gitDir];
  const add = (d: BStr): void => void (out.includes(d) || out.push(d));
  add(repo.commonDir);
  for (const e of readDirOrEmpty(repo.ctx.fs, repo.commonDir + "/worktrees")) add(`${repo.commonDir}/worktrees/${e.name}`);
  return out;
}

const storesOf = (repo: Repository): { dir: BStr; refs: RefStore }[] =>
  gitDirs(repo).map((dir) => ({ dir, refs: dir === repo.gitDir ? repo.refs : repo.openRefs(dir) }));

/** All refs, and HEAD of every work tree. */
export function* refRoots(repo: Repository): Generator<Root> {
  for (const { dir, refs } of storesOf(repo)) {
    if (dir === repo.gitDir) {
      for (const r of refs.list("refs/")) if (r.oid) yield { oid: r.oid, name: r.name };
    } else {
      for (const p of PER_WORKTREE) for (const r of refs.list(p)) if (r.oid) yield { oid: r.oid, name: r.name };
    }
    const head = refs.oid("HEAD");
    if (head) yield { oid: head, name: "HEAD" };
  }
}

/** Objects that reflog entries mention and that still exist. */
export function* reflogRoots(repo: Repository): Generator<Root> {
  const seen = new Set<Oid>();
  const gone = new Set<Oid>();
  for (const { dir, refs } of storesOf(repo)) {
    for (const name of refs.backend.listReflogs()) {
      if (dir !== repo.gitDir && name !== "HEAD" && !PER_WORKTREE.some((p) => name.startsWith(p))) continue;
      let told = false;
      for (const e of refs.reflog(name)) {
        for (const oid of [e.old, e.new]) {
          if (oid === repo.algo.nullOid || seen.has(oid)) continue;
          if (gone.has(oid) || !repo.odb.has(oid)) {
            gone.add(oid);
            if (!told) repo.ctx.warning(`reflog of '${name}' references pruned commits`);
            told = true;
            continue;
          }
          seen.add(oid);
          yield { oid, name: "" };
        }
      }
    }
  }
}

/** Blobs and trees that the index of any work tree refers to. */
export function* indexRoots(repo: Repository): Generator<Root> {
  for (const dir of gitDirs(repo)) {
    const ix = Index.read(repo, dir === repo.gitDir ? repo.indexPath : dir + "/index");
    for (const e of ix.entries) if (e.mode !== MODE_GITLINK) yield { oid: e.oid, name: e.path, type: "blob" };
    if (ix.cacheTree) yield* treeRoots(ix.cacheTree, "");
    for (const [path, u] of ix.resolveUndo ?? []) {
      for (let i = 0; i < 3; i++) if (u.oids[i] && u.modes[i] !== MODE_GITLINK) yield { oid: u.oids[i]!, name: path, type: "blob" };
    }
  }
}

function* treeRoots(t: CacheTree, path: BStr): Generator<Root> {
  if (t.count >= 0 && t.oid) yield { oid: t.oid, name: path, type: "tree" };
  for (const [name, c] of t.children) yield* treeRoots(c, path === "" ? name : `${path}/${name}`);
}
