import type { Invocation } from "../cli/command.js";
import { runGit } from "../cli/nested.js";
import { listTree, submoduleRule } from "../diff/compare.js";
import { DiffOptions } from "../diff/options.js";
import { Index, makeEntry, type IndexEntry } from "../index/index.js";
import { S_IFDIR, S_IFGITLINK, S_IFMT, type Stat } from "../platform/types.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { ExitError, fatal, GitError, strerror } from "../util/errors.js";
import { LockFile } from "../util/lock.js";
import type { Pathspec } from "../worktree/pathspec.js";
import { WorkTree } from "../worktree/worktree.js";

export type StagingMode =
  /** Commit the index as it is. */
  | "index"
  /** Update the index from tracked files first: all of them, or those that match. */
  | "tracked"
  /** Commit the last commit plus the files that match, whatever else is staged. */
  | "only"
  /** Let the user pick changes. */
  | "interactive";

/** The index a commit is made from, kept in lock files until the commit exists. */
export class Staging {
  /** File that holds it, as hooks see it. */
  readonly file: BStr;
  private constructor(
    private readonly repo: Repository,
    public ix: Index,
    readonly wt: WorkTree,
    /** Lock on the real index. */
    private readonly lock: LockFile | null,
    /** Lock file with the index of the commit, when that is not the coming index. */
    private readonly draft: LockFile | null,
  ) {
    const lockPath = draft?.lockPath ?? lock?.lockPath;
    this.file = lockPath ?? repo.ctx.env["GIT_INDEX_FILE"] ?? repo.shownGitPath("index");
  }

  /** Look again after a hook had the chance to change it. */
  reread(): void {
    this.ix = this.repo.readIndex(this.draft?.lockPath ?? this.lock?.lockPath);
    this.wt.useIndex(this.ix);
  }
  /** Make the new index the real one. */
  commit(): void {
    this.draft?.rollback();
    this.lock?.commit();
  }
  abandon(): void {
    this.draft?.rollback();
    this.lock?.rollback();
  }

  static async prepare(c: Invocation, mode: StagingMode, pathspec: Pathspec, o: { dryRun: boolean; interactive?: BStr[] }): Promise<Staging> {
    const { repo } = c;
    const wt = new WorkTree(repo);
    if (mode === "only") return Staging.partial(repo, wt, pathspec);
    const lock = repo.lockIndex();
    if (mode === "interactive") {
      const ix = repo.readIndex();
      wt.refresh(ix);
      ix.draftTo(lock);
      const r = await runGit(repo.ctx, ["add", ...(o.interactive ?? [])], { env: { GIT_INDEX_FILE: lock.lockPath }, stdin: "inherit", stdout: "inherit" });
      if (r.status !== 0) throw fatal("interactive add failed");
      const s = new Staging(repo, ix, wt, lock, null);
      s.reread();
      return s;
    }
    const ix = repo.readIndex();
    if (mode === "tracked") {
      stageTracked(repo, ix, wt, pathspec);
      settle(repo, ix, wt, o.dryRun);
      ix.draftTo(lock);
      return new Staging(repo, ix, wt, lock, null);
    }
    settle(repo, ix, wt, o.dryRun);
    if (ix.changed || ix.cacheChanged) ix.writeTo(lock);
    else lock.rollback();
    return new Staging(repo, ix, wt, null, null);
  }

  private static partial(repo: Repository, wt: WorkTree, pathspec: Pathspec): Staging {
    const ix = repo.readIndex();
    const paths = tracked(repo, ix, pathspec);
    const lock = repo.lockIndex();
    takeFiles(repo, ix, wt, paths);
    settle(repo, ix, wt, true);
    ix.draftTo(lock);
    const next = LockFile.take(repo.ctx, repo.gitPath(`next-index-${repo.ctx.platform.pid()}`));
    const own = lastCommitIndex(repo, ix);
    takeFiles(repo, own, wt, paths);
    settle(repo, own, wt, true);
    own.draftTo(next);
    return new Staging(repo, own, wt, lock, next);
  }
}

/** Refresh, and remember the trees while the entries are at hand. */
function settle(repo: Repository, ix: Index, wt: WorkTree, conflictsOk: boolean): void {
  wt.useIndex(ix);
  const { unmerged } = wt.refresh(ix);
  if (unmerged.length) {
    if (conflictsOk) return;
    refuseConflicts(repo, unmerged);
  }
  try {
    ix.writeTree();
  } catch {
    // Missing objects are reported when the commit is made.
  }
}

function refuseConflicts(repo: Repository, paths: readonly BStr[]): never {
  const { ctx, config } = repo;
  ctx.error("Committing is not possible because you have unmerged files.");
  if (config.bool("advice.resolveconflict", true)) ctx.hint("Fix them up in the work tree, and then use 'git add/rm <file>'\nas appropriate to mark resolution and make a commit.");
  ctx.err("fatal: Exiting because of an unresolved conflict.\n");
  for (const p of paths) ctx.out(`U\t${p}\n`);
  throw new ExitError(128);
}

/** The index of HEAD, with what the current index knows about unchanged files. */
function lastCommitIndex(repo: Repository, now: Index): Index {
  const ix = new Index(repo, now.path);
  ix.beforeWrite = now.beforeWrite;
  const head = repo.head();
  if (head === null) return ix;
  const known = new Map<BStr, IndexEntry>();
  for (const e of repo.readIndex().entries) if (e.stage === 0) known.set(e.path, e);
  const list: IndexEntry[] = [];
  listTree(repo, repo.node(head).tree, (path, mode, oid) => {
    const e = known.get(path);
    list.push(e && e.oid === oid && e.mode === mode && !e.intentToAdd ? { ...e, upToDate: false } : makeEntry(path, mode, oid));
  });
  ix.timeSec = now.timeSec;
  ix.timeNsec = now.timeNsec;
  ix.replaceAll(list);
  return ix;
}

/** Paths of the index and the last commit that match; every argument has to match something. */
function tracked(repo: Repository, ix: Index, pathspec: Pathspec): BStr[] {
  if (pathspec.empty) return [];
  const used = new Set<number>();
  const found = new Set<BStr>();
  const skipped = new Set<BStr>();
  for (const e of ix.entries) {
    if (!pathspec.matches(e.path, false, used)) continue;
    if (e.skipWorktree) skipped.add(e.path);
    else found.add(e.path);
  }
  const head = repo.head();
  if (head !== null) {
    listTree(repo, repo.node(head).tree, (path) => {
      if (!skipped.has(path) && pathspec.matches(path, false, used)) found.add(path);
    }, "", (dir) => pathspec.mayContain(dir));
  }
  if (reportUnused(repo, pathspec, used)) throw new ExitError(1);
  return [...found];
}

function reportUnused(repo: Repository, pathspec: Pathspec, used: Set<number>): boolean {
  const left = pathspec.unused(used);
  for (const it of left) repo.ctx.error(`pathspec '${it.original}' did not match any file(s) known to git`);
  return left.length > 0;
}

/** Bring these paths to the state they have in the work tree. */
function takeFiles(repo: Repository, ix: Index, wt: WorkTree, paths: readonly BStr[]): void {
  for (const path of paths) {
    const st = repo.ctx.fs.lstat(repo.workTree + "/" + path);
    if (st) stage(repo, ix, wt, path, st);
    else ix.remove(path);
  }
}

function stage(repo: Repository, ix: Index, wt: WorkTree, path: BStr, st: Stat): void {
  const { ctx } = repo;
  try {
    ix.add(wt.entryFor(ix, path, st), { replace: true });
  } catch (e) {
    if (e instanceof GitError) {
      ctx.error(e.message);
      if (!e.message.includes("can only add")) ctx.error(`unable to index file '${path}'`);
    } else {
      ctx.error(`open("${path}"): ${strerror(e)}`);
      ctx.error(`unable to index file '${path}'`);
    }
    throw fatal("updating files failed");
  }
}

/** What `git add -u` does: record changes to tracked files, deletions included. */
export function stageTracked(repo: Repository, ix: Index, wt: WorkTree, pathspec: Pathspec): void {
  const used = new Set<number>();
  const rules = new DiffOptions(repo);
  rules.loadUiConfig(repo.config);
  wt.useIndex(ix);
  const paths = new Map<BStr, IndexEntry>();
  for (const e of ix.entries) if (pathspec.matches(e.path, false, used) && !e.skipWorktree) paths.set(e.path, e);
  if (reportUnused(repo, pathspec, used)) throw new ExitError(128);
  for (const [path, e] of paths) {
    if (e.stage === 0 && e.assumeValid) continue;
    const st = wt.lstat(path);
    const link = (e.mode & S_IFMT) === S_IFGITLINK;
    if (link && submoduleRule(repo, rules, path) === "all") continue;
    if (!st) ix.remove(path);
    else if ((st.mode & S_IFMT) === S_IFDIR) {
      const head = wt.gitlinkHead(path);
      if (head === null) {
        if (!link) ix.remove(path);
      } else if (!link || e.stage !== 0 || head !== e.oid) stage(repo, ix, wt, path, st);
    } else if (e.stage !== 0 || e.intentToAdd || wt.isModified(ix, e, st)) stage(repo, ix, wt, path, st);
  }
}
