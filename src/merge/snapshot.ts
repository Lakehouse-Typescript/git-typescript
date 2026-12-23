import type { Index } from "../index/index.js";
import { isDir, S_IFLNK, S_IFMT, S_IFREG } from "../platform/types.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { WorkTree } from "../worktree/worktree.js";
import { stagedPaths } from "./apply.js";

type Saved = { mode: number; data: Uint8Array } | { link: string } | "missing" | "other";

/** Index and changed files at one moment, for undoing an attempt that failed. */
export class Snapshot {
  private readonly ix: Index;
  /** Tracked files that differed from the index. */
  private readonly changed = new Map<BStr, Saved>();  private readonly staged: BStr[];

  constructor(private readonly repo: Repository) {
    const ix = repo.readIndex();
    const wt = new WorkTree(repo, () => ix);
    wt.refresh(ix);
    for (const e of ix.rows) {
      if (e.upToDate || !wt.isModified(ix, e)) continue;
      this.changed.set(e.path, this.save(wt, e.path));
    }
    this.ix = ix;
    const head = repo.head();
    this.staged = stagedPaths(repo, ix, head === null ? null : repo.node(head).tree);
  }

  private save(wt: WorkTree, path: BStr): Saved {
    const { fs } = this.repo.ctx;
    const st = wt.lstat(path);
    if (!st) return "missing";
    const type = st.mode & S_IFMT;
    if (type === S_IFREG) return { mode: st.mode, data: fs.readFile(wt.abs(path)) };
    return type === S_IFLNK ? { link: fs.readlink(wt.abs(path)) } : "other";
  }

  restore(): void {
    const { repo, ix, changed } = this;
    const { fs } = repo.ctx;
    const now = repo.readIndex();
    const wt = new WorkTree(repo, () => ix);
    for (const path of new Set(now.rows.map((e) => e.path))) if (!path.endsWith("/") && !ix.has(path)) wt.remove(path);
    for (const e of ix.rows) {
      e.upToDate = false;
      const old = changed.get(e.path);
      if (old === undefined) {
        if (!e.skipWorktree && wt.isModified(ix, e)) wt.checkout(e, { force: true });
      } else if (old === "missing") wt.remove(e.path);
      else if (old === "other") {
        // Strategies do not touch directories in place of files.
      } else if ("link" in old) {
        wt.remove(e.path);
        wt.makeParents(e.path);
        fs.symlink(old.link, wt.abs(e.path));
      } else {
        wt.makeParents(e.path);
        fs.writeFile(wt.abs(e.path), old.data);
        fs.chmod(wt.abs(e.path), old.mode & 0o7777);
      }
    }
    const lock = repo.lockIndex();
    try {
      ix.writeTo(lock);
    } finally {
      lock.rollback();
    }
    if (this.changed.size > 0 || this.staged.length > 0) this.noteTree(wt);
  }

  /** Act like a stash that is applied: AUTO_MERGE is the tree that merging the changes back gives. */
  private noteTree(wt: WorkTree): void {
    const { repo } = this;
    const ix = this.ix.clone();
    for (const path of [...this.changed.keys(), ...this.staged.filter((p) => !ix.has(p))]) {
      const st = wt.lstat(path);
      if (st && isDir(st.mode)) continue;
      if (st) ix.add(wt.entryFor(ix, path, st));
      else ix.remove(path);
    }
    const tree = ix.writeTree();
    const head = repo.head();
    if (head !== null && repo.node(head).tree === tree) repo.ctx.out("Already up to date.\n");
    else repo.refs.setNote("AUTO_MERGE", tree);
  }
}
