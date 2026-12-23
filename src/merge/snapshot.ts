import type { Index } from "../index/index.js";
import { S_IFMT, S_IFREG } from "../platform/types.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { writeText } from "../util/fsutil.js";
import { WorkTree } from "../worktree/worktree.js";
import { stagedPaths } from "./apply.js";

/** Index and changed files at one moment, for undoing an attempt that failed. */
export class Snapshot {
  private readonly ix: Index;
  /** Tracked files that differed from the index; null for a missing one. */
  private readonly changed = new Map<BStr, { mode: number; data: Uint8Array } | null>();

  private readonly dirty: boolean;

  constructor(private readonly repo: Repository) {
    const ix = repo.readIndex();
    const wt = new WorkTree(repo, () => ix);
    wt.refresh(ix);
    for (const e of ix.entries) {
      if (e.upToDate || !wt.isModified(ix, e)) continue;
      const st = wt.lstat(e.path);
      if (!st) this.changed.set(e.path, null);
      else if ((st.mode & S_IFMT) === S_IFREG) this.changed.set(e.path, { mode: st.mode, data: repo.ctx.fs.readFile(wt.abs(e.path)) });
    }
    this.ix = ix;
    const head = repo.head();
    this.dirty = this.changed.size > 0 || stagedPaths(repo, ix, head === null ? null : repo.node(head).tree).length > 0;
  }

  restore(): void {
    const { repo, ix, changed } = this;
    const { fs } = repo.ctx;
    const now = repo.readIndex();
    const wt = new WorkTree(repo, () => ix);
    for (const path of new Set(now.entries.map((e) => e.path))) if (!ix.has(path)) wt.remove(path);
    for (const e of ix.entries) {
      e.upToDate = false;
      const old = changed.get(e.path);
      if (old === undefined) {
        if (!e.skipWorktree && wt.isModified(ix, e)) wt.checkout(e, { force: true });
      } else if (old === null) wt.remove(e.path);
      else {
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
    if (this.dirty) this.noteTree(wt);
  }

  /** Act like a stash that is applied: AUTO_MERGE is the tree that merging the changes back gives. */
  private noteTree(wt: WorkTree): void {
    const { repo } = this;
    const ix = this.ix.clone();
    for (const path of this.changed.keys()) {
      const st = wt.lstat(path);
      if (st) ix.add(wt.entryFor(ix, path, st));
      else ix.remove(path);
    }
    const tree = ix.writeTree();
    const head = repo.head();
    if (head !== null && repo.node(head).tree === tree) repo.ctx.out("Already up to date.\n");
    else writeText(repo.ctx.fs, repo.gitPath("AUTO_MERGE"), `${tree}\n`);
  }
}
