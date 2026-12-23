import { createCommit } from "../commit/create.js";
import { diffFiles, diffTreeIndex } from "../diff/compare.js";
import { DiffOptions } from "../diff/options.js";
import { applyChange, treeChanges } from "../diff/tree-patch.js";
import { Index, makeEntry } from "../index/index.js";
import type { Oid } from "../objects/hash.js";
import { shortBranch } from "../refs/tracking.js";
import type { Repository } from "../repository.js";
import { bin, unbin, type BStr } from "../util/bytes.js";
import { ExitError } from "../util/errors.js";
import { originOf } from "../worktree/origin.js";
import { Cleaner, findCleanable } from "../worktree/clean.js";
import { Pathspec } from "../worktree/pathspec.js";
import { moveHead, resetEntries, resetFiles } from "../worktree/reset.js";
import { restorePaths } from "../worktree/restore.js";
import { commitLine } from "../worktree/switch.js";
import { listUntracked } from "../worktree/untracked.js";
import { WorkTree } from "../worktree/worktree.js";
import { lockForStash, refuse, storeStash } from "./entry.js";

/** Saving local changes. */

export interface SaveRequest {
  message?: BStr | null;
  /** Untracked files too, or even ignored ones. */
  untracked?: "none" | "untracked" | "all";
  spec?: Pathspec | null;
  /** The same as text. */
  paths?: readonly BStr[];
  /** Only what is staged. */
  staged?: boolean;
  /** Leave in place what is staged. */
  keepIndex?: boolean;
  quiet?: boolean;
  /** Pick the changes: gets the tree of the index, returns the tree of the files to save, or null for nothing. */
  choose?: (index: Oid) => Promise<Oid | null>;
}

interface Saved {
  oid: Oid;
  message: BStr;
  indexTree: Oid;
  tree: Oid;
}

export class Saver {
  private readonly spec: Pathspec | null;
  private readonly ix: Index;
  private readonly head: Oid;
  private readonly headTree: Oid;

  constructor(
    private readonly repo: Repository,
    private readonly o: SaveRequest,
    /** Exit status when something is wrong. */
    private readonly status = 128,
  ) {
    this.spec = o.spec && !o.spec.empty ? o.spec : null;
    this.ix = this.refreshed();
    const head = repo.head();
    if (head === null) throw this.refuse("You do not have the initial commit yet");
    this.head = head;
    this.headTree = repo.node(head).tree;
    this.checkPaths();
  }

  private refuse(text: string): ExitError {
    return this.o.quiet ? new ExitError(this.status) : refuse(this.repo, text, this.status);
  }

  /** Every path asked for has to be tracked, unless untracked files are saved too. */
  private checkPaths(): void {
    const { repo, spec, o } = this;
    if (!spec || (o.untracked ?? "none") !== "none") return;
    const used = new Set<number>();
    for (const e of this.ix.rowsFor(spec)) spec.selects(e, used);
    const lost = spec.unused(used);
    if (!lost.length) return;
    for (const it of lost) repo.ctx.error(`pathspec '${Pathspec.fromTop(it)}' did not match any file(s) known to git`);
    throw refuse(repo, "Did you forget to 'git add'?", this.status);
  }

  /** Make the commits. Null when there is nothing to save. */
  async create(): Promise<Saved | null> {
    const { repo, o, ix } = this;
    const { ctx } = repo;
    const wt = new WorkTree(repo, () => ix);
    const staged = this.staged(ix).length > 0;
    const strays = this.strays(ix);
    if (!staged && !strays.length && !ix.unmerged() && !this.unstaged(ix, wt)) return null;

    const ref = repo.headRef();
    const branch = ref === null ? "(no branch)" : shortBranch(ref);
    const about = `${branch}: ${commitLine(repo, this.head)}`;
    const commit = (tree: Oid, parents: readonly Oid[], message: BStr): Oid => createCommit(repo, { tree, parents, message, sign: false, ...identity(repo) });

    if (ix.unmerged()) {
      ctx.err(ix.rows.filter((e) => e.stage !== 0).map((e) => `${e.path}: unmerged (${e.oid})\n`).join(""));
      throw this.refuse("Cannot save the current index state");
    }
    const indexTree = ix.writeTree();
    const index = commit(indexTree, [this.head], `index on ${about}\n`);
    const extra: Oid[] = (o.untracked ?? "none") !== "none" ? [commit(this.straysTree(strays, wt), [], `untracked files on ${about}\n`)] : [];

    let tree: Oid;
    if (o.choose) {
      const chosen = await o.choose(indexTree);
      if (chosen === null) throw this.refuse("No changes selected");
      tree = chosen;
    } else if (o.staged) {
      if (ix.writeTree() === this.headTree) throw this.refuse("No staged changes");
      tree = indexTree;
    } else tree = this.filesTree(ix, wt);

    const message = o.message ? `On ${branch}: ${o.message}` : `WIP on ${about}`;
    return { oid: commit(tree, [this.head, index, ...extra], message), message, indexTree, tree };
  }

  /** Save, put the result on the list and clean up. */
  async push(): Promise<number> {
    const { repo, o } = this;
    const { ctx } = repo;
    const s = await this.create();
    if (!s) {
      if (!o.quiet) ctx.out("No local changes to save\n");
      return 0;
    }
    storeStash(repo, s.oid, s.message);
    if (!o.quiet) ctx.out(`Saved working directory and index state ${s.message}\n`);
    if (o.staged || o.choose) {
      if (!this.takeBack(s)) return this.status;
    } else {
      this.removeStrays();
      if (this.spec) this.restoreSome();
      else if (!this.restoreAll()) return this.status;
    }
    if (o.keepIndex) restorePaths(repo, o.paths?.length ? o.paths : [":/"], { tree: s.indexTree, staged: true, worktree: true, overlay: false });
    return 0;
  }

  // ---- finding what there is

  private refreshed(): Index {
    const { repo } = this;
    const lock = lockForStash(repo, this.status);
    try {
      const ix = repo.readIndex();
      const r = new WorkTree(repo, () => ix).refresh(ix);
      repo.ctx.out(r.unmerged.map((p) => `${p}: needs merge\n`).join(""));
      if (ix.changed) ix.writeTo(lock);
      return ix;
    } finally {
      lock.rollback();
    }
  }

  private options(): DiffOptions {
    const d = new DiffOptions(this.repo);
    d.recursive = true;
    d.ignoreSubmodules = "all";
    d.pathspec = this.spec;
    return d;
  }
  private staged(ix: Index): BStr[] {
    return diffTreeIndex(this.repo, this.headTree, ix, null, this.options(), { cached: true }).map((p) => (p.two.mode ? p.two.path : p.one.path));
  }
  private unstaged(ix: Index, wt: WorkTree): boolean {
    return !this.o.staged || !this.staged(ix).length ? diffFiles(this.repo, ix, wt, this.options()).length > 0 : true;
  }

  /** Untracked files to save. */
  private strays(ix: Index): BStr[] {
    const { repo, o } = this;
    const how = o.untracked ?? "none";
    if (how === "none") return [];
    const r = listUntracked(repo, ix, { pathspec: this.spec, overFiles: true, ignored: how === "all" ? "traditional" : "no" });
    return [...r.untracked, ...r.ignored].sort((a, b) => (a < b ? -1 : 1)).filter((p) => {
      if (!p.endsWith("/")) return true;
      repo.ctx.err(`Ignoring path ${p}\n`);
      return false;
    });
  }
  private straysTree(paths: readonly BStr[], wt: WorkTree): Oid {
    const ix = new Index(this.repo, "");
    return this.withFiles(ix, wt, paths).writeTree();
  }

  /** The index with the files in place of its entries where they differ from HEAD. */
  private filesTree(ix: Index, wt: WorkTree): Oid {
    for (const e of ix.rows) {
      if (!e.intentToAdd || !wt.lstat(e.path)) continue;
      this.repo.ctx.error(`Entry '${e.path}' not uptodate. Cannot merge.`);
      throw this.refuse("Cannot save the current worktree state");
    }
    const changed = diffTreeIndex(this.repo, this.headTree, ix, wt, this.options()).map((p) => (p.two.mode ? p.two.path : p.one.path));
    return this.withFiles(ix.clone(), wt, changed).writeTree();
  }

  private withFiles(ix: Index, wt: WorkTree, paths: readonly BStr[]): Index {
    const gone: BStr[] = [];
    const found = [];
    for (const p of paths) {
      const st = wt.behindSymlink(p) ? null : wt.lstat(p);
      if (!st && ix.get(p)?.skipWorktree) continue;
      if (st && !wt.isRealDir(p)) found.push(wt.entryFor(ix, p, st, { write: true, quiet: true }));
      else if (!st) gone.push(p);
    }
    ix.removeMany(gone);
    ix.addMany(found);
    return ix;
  }

  // ---- cleaning up

  private removeStrays(): void {
    const { repo, o } = this;
    const how = o.untracked ?? "none";
    if (how === "none") return;
    const cleaner = new Cleaner(repo, { quiet: true });
    for (const p of findCleanable(repo, repo.readIndex(), { dirs: true, ignored: how === "all" ? "too" : "keep", spec: this.spec })) cleaner.remove(p);
  }

  private withIndex<T>(f: (ix: Index) => T): T {
    const { repo } = this;
    const lock = lockForStash(repo, this.status);
    try {
      const ix = repo.readIndex();
      const r = f(ix);
      ix.writeTo(lock);
      return r;
    } finally {
      lock.rollback();
    }
  }

  private restoreAll(): boolean {
    const { repo, head } = this;
    if (!this.withIndex((ix) => resetFiles(repo, ix, head, "hard", { origin: originOf(repo, "HEAD", head) }))) return false;
    moveHead(repo, head, "HEAD");
    return true;
  }

  /** Bring the selected paths back to what HEAD has. */
  private restoreSome(): void {
    const { repo, headTree, spec } = this;
    this.withIndex((ix) => {
      const wt = new WorkTree(repo, () => ix);
      const changed = new Set(this.staged(ix));
      for (const p of diffTreeIndex(repo, headTree, ix, wt, this.options())) changed.add(p.two.mode ? p.two.path : p.one.path);
      resetEntries(repo, ix, headTree, { spec: spec! });
      for (const p of changed) {
        const e = ix.get(p);
        if (e) wt.checkout(e, { force: true });
        else wt.remove(p);
      }
    });
  }

  /** Undo in the files what was saved, and in the index too as far as it was selected. */
  private takeBack(s: Saved): boolean {
    const { repo, spec, headTree } = this;
    return this.withIndex((ix) => {
      if (!undoInFiles(repo, ix, headTree, s.tree)) {
        repo.ctx.err("Cannot remove worktree changes\n");
        return false;
      }
      resetEntries(repo, ix, headTree, spec ? { spec } : {});
      if (!spec) moveHead(repo, this.head, "HEAD");
      new WorkTree(repo, () => ix).refresh(ix);
      return true;
    });
  }
}

/** Without a name configured the stash still works. */
function identity(repo: Repository): { author?: BStr; committer?: BStr } {
  const who = "git stash <git@stash>";
  const stamp = `${repo.ctx.clock.now()} +0000`;
  const known = (role: "author" | "committer"): boolean => {
    try {
      repo.ident(role);
      return true;
    } catch (e) {
      if (e instanceof ExitError) return false;
      return false;
    }
  };
  return { ...(known("author") ? {} : { author: `${who} ${stamp}` }), ...(known("committer") ? {} : { committer: `${who} ${stamp}` }) };
}

/** Take the change between two trees out of the files. False, with nothing changed, when they have moved on. */
export function undoInFiles(repo: Repository, ix: Index, from: Oid, to: Oid): boolean {
  const { ctx } = repo;
  const wt = new WorkTree(repo, () => ix);
  const read = (mode: number, oid: Oid): BStr => (mode ? bin(repo.odb.read(oid).data) : "");
  const todo: (() => void)[] = [];
  let good = true;
  for (const { one, two } of treeChanges(repo, from, to)) {
    const path = two.mode ? two.path : one.path;
    const st = wt.lstat(path);
    const put = (text: BStr): void => void todo.push(() => wt.checkout(makeEntry(path, one.mode, one.oid), { force: true, content: unbin(text) }));
    if (!two.mode) {
      if (st) {
        ctx.error(`${path}: already exists in working directory`);
        good = false;
      } else put(read(one.mode, one.oid));
      continue;
    }
    if (!st) {
      ctx.error(`${path}: No such file or directory`);
      good = false;
      continue;
    }
    const r = applyChange(bin(wt.readBlob(path, st)), read(one.mode, one.oid), read(two.mode, two.oid), true);
    if (typeof r === "number") {
      ctx.error(`patch failed: ${path}:${r}`);
      ctx.error(`${path}: patch does not apply`);
      good = false;
    } else if (one.mode) put(r);
    else todo.push(() => wt.remove(path));
  }
  if (good) for (const f of todo) f();
  return good;
}
