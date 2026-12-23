import type { Oid } from "../objects/hash.js";
import { CacheTree, Index } from "../index/index.js";
import { isValidRefName } from "../refs/names.js";
import type { RefStore } from "../refs/store.js";
import type { NamedObject } from "../revision/objects.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { readDirOrEmpty, readText } from "../util/fsutil.js";
import { MODE_GITLINK, MODE_TREE } from "../objects/tree.js";

/** Everything in a repository, with all its work trees, that keeps objects alive. */

export interface Root extends NamedObject {
  name: BStr;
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

/** Whoever deletes what is unreachable must not go on when a ref cannot be followed. */
function* sound(repo: Repository, complaint: string, refs: Iterable<{ name: BStr; oid: Oid | null; symref?: BStr }>): Generator<Root> {
  const strict = repo.ctx.envBool("GIT_REF_PARANOIA", true);
  for (const { name, oid, symref } of refs) {
    if (symref !== undefined && oid === null) continue;
    const named = oid !== null && (name === "HEAD" || isValidRefName(name));
    if (named && (repo.odb.has(oid) || repo.partial)) yield { oid, name };
    else if (strict) throw fatal(`${complaint} ${name}`, "REF_INVALID");
    else if (named) repo.ctx.error(`${name} does not point to a valid object!`);
  }
}

/** All refs, and HEAD of every work tree. */
export function* refRoots(repo: Repository, complaint = "bad object"): Generator<Root> {
  for (const { dir, refs } of storesOf(repo)) {
    if (dir === repo.gitDir) {
      yield* sound(repo, complaint, refs.list("refs/", { broken: true }));
    } else {
      for (const p of PER_WORKTREE) yield* sound(repo, complaint, refs.list(p, { broken: true }));
    }
    const oid = refs.oid("HEAD");
    if (oid) yield* sound(repo, complaint, [{ oid, name: "HEAD" }]);
  }
}

/** Where a rebase began and the local changes it put aside; only files know them. */
export function* rebaseRoots(repo: Repository): Generator<Root> {
  for (const dir of gitDirs(repo)) {
    for (const file of ["merge/autostash", "merge/orig-head", "apply/autostash", "apply/orig-head"]) {
      const oid = readText(repo.ctx.fs, `${dir}/rebase-${file}`)?.slice(0, repo.algo.hexsz);
      if (oid && repo.odb.has(oid)) yield { oid, name: "" };
    }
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
    for (const e of ix.rows) {
      if (e.mode === MODE_TREE) yield { oid: e.oid, name: e.path.replace(/\/$/, ""), type: "tree" };
      else if (e.mode !== MODE_GITLINK) yield { oid: e.oid, name: e.path, type: "blob" };
    }
    fillTrees(ix);
    if (ix.cacheTree) yield* treeRoots(ix.cacheTree, "");
    for (const [path, u] of ix.resolveUndo ?? []) {
      for (let i = 0; i < 3; i++) if (u.oids[i] && u.modes[i] !== MODE_GITLINK) yield { oid: u.oids[i]!, name: path, type: "blob" };
    }
  }
}

/** The trees of a sparse index are filled in when it is unfolded. */
export function fillTrees(ix: Index): void {
  if (ix.sparse && ix.cacheTree?.count === -1 && ix.rows.every((e) => e.stage === 0)) ix.writeTree({ missingOk: true });
}

function* treeRoots(t: CacheTree, path: BStr): Generator<Root> {
  if (t.count >= 0 && t.oid) yield { oid: t.oid, name: path, type: "tree" };
  for (const [name, c] of t.children) yield* treeRoots(c, path === "" ? name : `${path}/${name}`);
}
