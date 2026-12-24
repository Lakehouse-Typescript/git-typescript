import { applyArguments } from "../apply/arguments.js";
import { Applier } from "../apply/engine.js";
import { createCommit } from "../commit/create.js";
import { diffFiles, diffTreeIndex } from "../diff/compare.js";
import { DiffOptions } from "../diff/options.js";
import { treePatch } from "../diff/tree-patch.js";
import { Index, type IndexEntry } from "../index/index.js";
import type { Oid } from "../objects/hash.js";
import { isDir, isGitlink, type Stat } from "../platform/types.js";
import { shortBranch } from "../refs/tracking.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { ExitError, fatal, GitError } from "../util/errors.js";
import { TempFile } from "../util/tempfile.js";
import { originOf } from "../worktree/origin.js";
import { Cleaner, findCleanable } from "../worktree/clean.js";
import { selectPatches, type PatchOptions } from "../worktree/patch-select.js";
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
  /** Let the user pick the changes. */
  choose?: PatchOptions;
}

interface Saved {
  oid: Oid;
  message: BStr;
  indexTree: Oid;
  tree: Oid;
  untracked: readonly BStr[];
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
    this.checkPaths();
    this.ix = this.refreshed();
    const head = repo.head();
    if (head === null) {
      repo.ctx.because("REVISION_NOT_FOUND");
      throw this.refuse("You do not have the initial commit yet");
    }
    this.head = head;
    this.headTree = repo.node(head).tree;
  }

  private refuse(text: string): ExitError {
    return this.o.quiet ? new ExitError(this.status) : refuse(this.repo, text, this.status);
  }

  /** Every path asked for has to be tracked, unless untracked files are saved too. */
  private checkPaths(): void {
    const { repo, spec, o } = this;
    if (!spec || (o.untracked ?? "none") !== "none") return;
    const used = new Set<number>();
    for (const e of repo.readIndex().rowsFor(spec)) spec.selects(e, used);
    const lost = spec.unused(used);
    if (!lost.length) return;
    for (const it of lost) repo.ctx.error(`pathspec '${Pathspec.fromTop(it)}' did not match any file(s) known to git`, "NOT_FOUND");
    throw refuse(repo, "Did you forget to 'git add'?", this.status);
  }

  /** Make the commits. Null when there is nothing to save. */
  async create(): Promise<Saved | null> {
    const { repo, o, ix } = this;
    const { ctx } = repo;
    const wt = new WorkTree(repo, () => ix);
    const staged = this.staged(ix).length > 0;
    const strays = this.strays(ix);
    const torn = ix.rows.some((e) => e.stage !== 0 && (!this.spec || this.spec.selects(e)));
    if (!staged && !strays.length && !torn && !this.unstaged(ix, wt)) return null;

    const ref = repo.headRef();
    const branch = ref === null ? "(no branch)" : shortBranch(ref);
    const about = `${branch}: ${commitLine(repo, this.head)}`;
    const commit = (tree: Oid, parents: readonly Oid[], message: BStr): Oid => createCommit(repo, { tree, parents, message, sign: false, ...identity(repo) });

    if (ix.unmerged()) {
      ctx.because("IN_PROGRESS");
      ctx.err(ix.rows.filter((e) => e.stage !== 0).map((e) => `${e.path}: unmerged (${e.oid})\n`).join(""));
      throw this.refuse("Cannot save the current index state");
    }
    const indexTree = this.indexTree(ix);
    const index = commit(indexTree, [this.head], `index on ${about}\n`);
    const extra: Oid[] = (o.untracked ?? "none") !== "none" ? [commit(this.straysTree(strays, wt), [], `untracked files on ${about}\n`)] : [];

    let tree: Oid;
    if (o.choose) {
      tree = await this.chosenTree(o.choose);
      if (tree === this.headTree) throw this.refuse("No changes selected");
    } else if (o.staged) {
      if (ix.writeTree() === this.headTree) throw this.refuse("No staged changes");
      tree = indexTree;
    } else tree = this.filesTree(ix, wt);

    const message = o.message ? `On ${branch}: ${o.message}` : `WIP on ${about}`;
    return { oid: commit(tree, [this.head, index, ...extra], message), message, indexTree, tree, untracked: strays };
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
    ctx.stdout.flush();
    if (o.staged || o.choose) {
      if (!this.takeBack(s)) return this.status;
    } else {
      if (this.spec) this.restoreSome(this.spec);
      else {
        this.removeStrays(new Set(s.untracked));
        if (!this.restoreAll()) return this.status;
      }
    }
    if (!o.keepIndex || o.choose) return 0;
    if (o.staged) this.withIndex((ix) => resetEntries(repo, ix, s.indexTree));
    else if (repo.tree(s.indexTree).length) restorePaths(repo, o.paths?.length ? o.paths : [":/"], { tree: s.indexTree, staged: true, worktree: true, overlay: false });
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
      repo.ctx.stdout.flush();
      try {
        ix.writeTo(lock);
      } catch (e) {
        if (!(e instanceof GitError)) throw e;
        if (e.detail !== null) repo.ctx.error(e.detail);
        repo.ctx.error("could not write index");
        throw new ExitError(this.status);
      }
      return ix;
    } finally {
      lock.rollback();
    }
  }

  private indexTree(ix: Index): Oid {
    try {
      return ix.writeTree();
    } catch (e) {
      if (!(e instanceof GitError) || e.code !== "OBJECT_NOT_FOUND") throw e;
      this.repo.ctx.error(e.message);
      throw this.refuse("Cannot save the current index state");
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
    return [...r.untracked, ...r.ignored].sort((a, b) => (a < b ? -1 : 1));
  }
  /** Repositories inside of this one cannot be saved. */
  private straysTree(paths: readonly BStr[], wt: WorkTree): Oid {
    const files = paths.filter((p) => !p.endsWith("/"));
    for (const p of paths) if (p.endsWith("/")) this.repo.ctx.err(`Ignoring path ${p}\n`);
    return this.withFiles(new Index(this.repo, ""), wt, files, "Cannot save the untracked files").writeTree();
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

  /** HEAD with the changes in the files that the user picks. */
  private async chosenTree(picks: PatchOptions): Promise<Oid> {
    const { repo, headTree, o } = this;
    using file = TempFile.create(repo.ctx, "stash-index-", "", repo.gitDir);
    Index.fromTree(repo, headTree, file.path).write();
    await selectPatches(repo, { verb: "Stash", where: "", tree: headTree, change: "index", indexFile: file.path }, o.paths ?? [], picks);
    repo.ctx.stdout.flush();
    return repo.readIndex(file.path).writeTree();
  }

  private withFiles(ix: Index, wt: WorkTree, paths: readonly BStr[], failure = "Cannot save the current worktree state"): Index {
    const gone: BStr[] = [];
    const found = [];
    using fresh = this.repo.newObjects();
    const stop = (why: string): never => {
      this.repo.ctx.err(`fatal: ${why}\n`);
      throw this.refuse(failure);
    };
    const entry = (p: BStr, st: Stat): IndexEntry => {
      try {
        return wt.entryFor(ix, p, st, { write: true });
      } catch (e) {
        if (e instanceof GitError && e.code === "FATAL") return stop(e.message);
        throw e;
      }
    };
    for (const p of paths) {
      const refuse = (why: string): never => {
        this.repo.ctx.error(why);
        return stop(`Unable to process path ${p}`);
      };
      if (wt.beyondLink(p)) refuse(`'${p}' is beyond a symbolic link`);
      const st = wt.lstat(p, (why) => refuse(`lstat("${p}"): ${why}`));
      if (!st && ix.get(p)?.skipWorktree) continue;
      const old = ix.get(p);
      if (st && old && wt.isUnchanged(ix, old, st)) continue;
      if (st && !wt.isRealDir(p)) found.push(entry(p, st));
      else if (!st) gone.push(p);
    }
    fresh.finish();
    ix.removeMany(gone);
    ix.addMany(found);
    return ix;
  }

  // ---- cleaning up

  private removeStrays(stored: ReadonlySet<BStr>): void {
    const { repo, o } = this;
    const how = o.untracked ?? "none";
    if (how === "none") return;
    const cleaner = new Cleaner(repo, { quiet: true });
    for (const p of findCleanable(repo, repo.readIndex(), { dirs: true, ignored: how === "all" ? "too" : "keep", spec: null, only: stored })) cleaner.remove(p);
  }

  /** Take what is a directory by now out of an index, or replace it by the repository there. */
  private yieldToDirectories(ix: Index, wt: WorkTree, paths: readonly BStr[]): void {
    for (const p of paths) {
      const e = ix.get(p);
      const st = e && !isGitlink(e.mode) ? wt.lstat(p) : null;
      if (!st || !isDir(st.mode)) continue;
      if (wt.nested(p) !== null) ix.add(wt.entryFor(ix, p, st), { replace: true });
      else ix.remove(p);
    }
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
    if (!this.withIndex((ix) => resetFiles(repo, ix, head, "hard", { origin: originOf(repo, "HEAD", head) }))) {
      repo.ctx.err("fatal: Could not reset index file to revision 'HEAD'.\n");
      return false;
    }
    moveHead(repo, head, "HEAD");
    return true;
  }

  /** Bring the selected paths back to what HEAD has. When that fails, the changes stay in the index, as they are in the files. */
  private restoreSome(spec: Pathspec): void {
    const { repo, headTree } = this;
    const now = this.withIndex((ix) => {
      const wt = new WorkTree(repo, () => ix);
      if ((this.o.untracked ?? "none") !== "none") this.addStrays(ix, wt, spec);
      const changed = new Set(this.staged(ix));
      for (const p of diffTreeIndex(repo, headTree, ix, wt, this.options())) changed.add(p.two.mode ? p.two.path : p.one.path);
      const tracked = [...changed].filter((p) => ix.has(p));
      this.withFiles(ix, wt, tracked);
      this.yieldToDirectories(ix, wt, tracked);
      return ix.writeTree();
    });
    if (!this.unapply(treePatch(repo, headTree, now, { context: 3, binary: true, pathspec: spec }), ["--index"])) throw new ExitError(this.status);
  }

  private addStrays(ix: Index, wt: WorkTree, spec: Pathspec): void {
    const files = this.strays(ix).filter((p) => !p.endsWith("/"));
    const used = new Set<number>();
    for (const e of ix.rowsFor(spec)) spec.selects(e, used);
    for (const p of files) spec.matches(p, false, used);
    const lost = spec.unused(used).find((it) => !it.exclude && !wt.lstat(it.match));
    if (lost) throw fatal(`pathspec '${Pathspec.fromTop(lost)}' did not match any files`, "NOT_FOUND");
    this.withFiles(ix, wt, files);
  }

  /** Undo a patch. False when that did not work, which has been told then. */
  private unapply(patch: BStr, args: readonly string[]): boolean {
    const { repo } = this;
    const { options } = applyArguments(repo.ctx, repo.config, [...args, "-R"]);
    options.prefix = "";
    try {
      return new Applier(repo.ctx, repo, options, repo.config).run([{ name: "<stdin>", text: patch }]) === 0;
    } catch (e) {
      if (e instanceof GitError) repo.ctx.err(`fatal: ${e.message}\n`);
      else if (!(e instanceof ExitError)) throw e;
      return false;
    }
  }

  /** Undo in the files what was saved, and in the index too as far as it was selected. */
  private takeBack(s: Saved): boolean {
    const { repo, o, spec, headTree } = this;
    if (!this.unapply(treePatch(repo, headTree, s.tree, { context: 1, binary: !o.choose }), [])) {
      if (!o.quiet) repo.ctx.err("Cannot remove worktree changes\n");
      return false;
    }
    if (o.choose && o.keepIndex) return true;
    return this.withIndex((ix) => {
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
