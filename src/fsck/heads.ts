import { MODE_GITLINK, MODE_TREE } from "../objects/tree.js";
import type { Oid } from "../objects/hash.js";
import { type CacheTree, Index } from "../index/index.js";
import { fillTrees, gitDirs } from "../packs/roots.js";
import { revisions } from "../revision/parse.js";
import type { BStr } from "../util/bytes.js";
import type { Checker } from "./checker.js";
import { BAD_LINK, BAD_OBJECT, BAD_REF } from "./options.js";

/** What a check starts from. */

/** Objects given by the user. */
export function namedHeads(c: Checker, names: readonly BStr[]): void {
  for (const name of names) {
    const oid = revisions(c.repo).find(name)?.oid;
    if (oid === undefined) {
      c.fail(BAD_OBJECT, `invalid parameter: expected sha1, got '${name}'`);
      continue;
    }
    const k = c.parse(oid);
    if (!k) {
      if (!c.isPromised(oid)) c.fail(BAD_LINK, `${name}: invalid sha1 pointer ${oid}`);
      continue;
    }
    c.foundHead();
    c.start(k, name);
  }
}

/** All refs, and HEAD of every work tree. */
export function refHeads(c: Checker): void {
  const { repo } = c;
  const { nullOid } = repo.algo;
  const ref = (name: BStr, oid: Oid): void => {
    const k = c.parse(oid);
    if (!k) {
      if (c.isPromised(oid)) c.foundHead();
      else c.fail(BAD_LINK, `${name}: invalid sha1 pointer ${oid}`);
      return;
    }
    if (k.type !== "commit" && (name === "HEAD" || name.startsWith("refs/heads/"))) c.fail(BAD_REF, `${name}: not a commit`);
    c.foundHead();
    c.start(k, name);
  };
  for (const r of repo.refs.list("refs/", { broken: true })) ref(r.name, r.broken || r.oid === null ? nullOid : r.oid);
  for (const dir of gitDirs(repo)) {
    const refs = dir === repo.gitDir ? repo.refs : repo.openRefs(dir);
    const oid = refs.oid("HEAD");
    if (oid === null || oid === nullOid) continue;
    ref(dir === repo.gitDir ? "HEAD" : dir === repo.commonDir ? "main-worktree/HEAD" : `worktrees/${dir.slice(dir.lastIndexOf("/") + 1)}/HEAD`, oid);
  }
}

/** Everything the reflogs of all work trees mention. */
export function reflogHeads(c: Checker): void {
  const { repo } = c;
  for (const dir of gitDirs(repo)) {
    const { refs } = dir === repo.gitDir ? repo : { refs: repo.openRefs(dir) };
    for (const name of refs.backend.listReflogs()) {
      for (const e of refs.reflog(name)) {
        c.note(`Checking reflog ${e.old}->${e.new}`);
        for (const oid of [e.old, e.new]) {
          if (oid === repo.algo.nullOid) continue;
          const k = c.known.peek(oid);
          if (k?.present) c.start(k, oid === e.new ? `${name}@{${e.time}}` : null);
          else if (!c.isPromised(oid)) c.fail(BAD_LINK, `${name}: invalid reflog entry ${oid}`);
        }
      }
    }
  }
}

/** What the indexes of all work trees hold. */
export function indexHeads(c: Checker): void {
  const { repo } = c;
  for (const dir of gitDirs(repo)) {
    const path = dir === repo.gitDir ? repo.indexPath : `${dir}/index`;
    const ix = Index.read(repo, path, true);
    const shown = repo.showFile(path);
    // Our own index is not named, any other is.
    const prefix = dir === repo.gitDir ? ":" : `${shown}:`;
    for (const e of ix.entries) {
      if (e.mode === MODE_GITLINK || e.oid === repo.algo.nullOid) continue;
      const k = c.as(e.oid, e.mode === MODE_TREE ? "tree" : "blob");
      if (k) c.start(k, prefix + e.path);
    }
    const point = (oid: Oid, what: BStr, name: BStr): boolean => {
      const k = c.parse(oid);
      if (!k) {
        c.fail(BAD_REF, `${oid}: invalid sha1 pointer in ${what} of ${shown}`);
        return false;
      }
      c.start(k, name);
      if (what === "cache-tree" && k.type !== "tree") c.fail(BAD_REF, `non-tree in ${what} of ${shown}`);
      return true;
    };
    const tree = (t: CacheTree): void => {
      c.note(`Checking cache tree of ${shown}`);
      if (t.count >= 0 && t.oid !== null && !point(t.oid, "cache-tree", prefix)) return;
      for (const [, sub] of t.children) tree(sub);
    };
    fillTrees(ix);
    if (ix.cacheTree) tree(ix.cacheTree);
    for (const [name, u] of ix.resolveUndo ?? []) {
      for (let i = 0; i < 3; i++) if (u.modes[i] && u.oids[i]) point(u.oids[i]!, "resolve-undo", `${prefix}${name}`);
    }
  }
}
