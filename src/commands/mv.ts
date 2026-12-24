import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import type { Index } from "../index/index.js";
import { isDir, isGitlink, isLnk, isReg, type FileSystem, type Stat } from "../platform/types.js";
import type { Repository } from "../repository.js";
import { reconnect, gitmodulesClean, renameInGitmodules, stageGitmodules } from "../submodule/relocate.js";
import { checkGitFile, populatedGitDir } from "../submodule/repo.js";
import { advise } from "../util/advice.js";
import type { BStr } from "../util/bytes.js";
import { fatal, isErrno, strerror } from "../util/errors.js";
import { mkdirs } from "../util/fsutil.js";
import { dirname } from "../util/paths.js";
import { PathRules } from "../util/path-safety.js";
import { pathArgument } from "../worktree/arguments.js";
import { loadSparse, type SparsePatterns } from "../worktree/sparse.js";
import { reportSparse } from "../worktree/stage.js";
import { WorkTree } from "../worktree/worktree.js";

interface Move {
  from: BStr;
  to: BStr;
  /** Moved on disk together with the directory it is in. */
  carried: boolean;
  /** Only the index knows it: the file is outside of the sparse checkout. */
  absent: boolean;
  /** What a directory stands for in the index. */
  kind: "file" | "directory" | "submodule";
  /** Where a submodule that has a ".git" file keeps its repository. */
  gitDir?: BStr;
}

export function mv(c: Invocation): number {
  const { ctx } = c;
  const o = { verbose: false, dryRun: false, force: false, skip: false, sparse: false };
  const opts = new Options(ctx, ["git mv [-v] [-f] [-n] [-k] <source> <destination>", "git mv [-v] [-f] [-n] [-k] <source>... <destination-directory>"])
    .bool("v,verbose", "be verbose", (v) => (o.verbose = v))
    .bool("n,dry-run", "dry run", (v) => (o.dryRun = v))
    .bool("f,force", "force move/rename even if target exists", (v) => (o.force = v), { complete: "never" })
    .flag("k", "skip move/rename errors", () => (o.skip = true))
    .bool("sparse", "allow updating entries outside of the sparse-checkout cone", (v) => (o.sparse = v));
  const args = opts.parse(c.args);
  if (args.length < 2) throw opts.usageError();
  const { repo } = c;
  using lock = repo.lockIndex();
  const ix = repo.readIndex();
  const mover = new Mover(repo, ix, o);
  mover.plan(args.slice(0, -1), args[args.length - 1]!);
  if (mover.reportOutside() && !o.skip) return 1;
  mover.run();
  if (!o.dryRun && ix.changed) ix.writeTo(lock, { failure: "Unable to write new index file" });
  return 0;
}

interface MoveOptions {
  verbose: boolean;
  dryRun: boolean;
  force: boolean;
  skip: boolean;
  sparse: boolean;
}

class Mover {
  private readonly wt: WorkTree;
  private readonly patterns: SparsePatterns | null;
  private readonly rules: PathRules;
  private moves: Move[] = [];
  /** Whether a directory that is not checked out may be moved. */
  private absentSource = false;
  /** Whether files go to a place outside of the cone, where only changed ones are kept on disk. */
  private leaving = false;
  private readonly outside = new Set<BStr>();
  private readonly targets = new Set<BStr>();
  /** New places of entries that are checked out. */
  private readonly moved = new Set<BStr>();
  private readonly dirty: BStr[] = [];

  constructor(
    private readonly repo: Repository,
    private readonly ix: Index,
    private readonly o: MoveOptions,
  ) {
    this.wt = new WorkTree(repo, () => ix);
    this.patterns = loadSparse(repo);
    this.rules = new PathRules(repo.config);
  }

  private lstat(path: BStr): Stat | null {
    try {
      return path === "" ? null : this.repo.ctx.fs.lstat(this.wt.abs(path));
    } catch (e) {
      if (!isErrno(e, "EACCES")) throw e;
      return null;
    }
  }

  /** A directory of which the index holds files that are not checked out. */
  private sparseDir(path: BStr): boolean {
    return this.patterns !== null && this.ix.under(path.replace(/\/+$/, "")).some((e) => e.skipWorktree);
  }

  plan(sources: readonly BStr[], destination: BStr): void {
    const { repo, o } = this;
    const from = sources.map((s) => {
      const p = pathArgument(repo, s);
      return s.endsWith("/") ? p.slice(0, -1) : p;
    });
    let to = pathArgument(repo, destination);
    const st = this.lstat(to);
    const real = to === "" || (st !== null && isDir(st.mode));
    const into = real || this.sparseDir(to);
    this.absentSource = real && from.length === 1;
    this.leaving = o.sparse && !real && this.patterns?.cone === true && (into || !this.patterns.includes(to));
    if (!into && from.length > 1) throw fatal(`destination '${to}' is not a directory`);
    if (into && to !== "" && !to.endsWith("/")) to += "/";
    // A directory may be given its new name with a slash.
    const only = this.lstat(from[0]!);
    if (!into && only !== null && isDir(only.mode)) to = to.replace(/\/+$/, "");
    const queue: Move[] = from.map((f) => ({ from: f, to: into ? to + f.slice(f.lastIndexOf("/") + 1) : to, carried: false, absent: false, kind: "file" as const }));
    for (let i = 0; i < queue.length; i++) {
      const m = queue[i]!;
      if (o.dryRun) repo.ctx.out(`Checking rename of '${m.from}' to '${m.to}'\n`);
      const problem = this.check(m, queue);
      if (problem === null) this.moves.push(m);
      else if (problem !== "" && !o.skip) throw fatal(`${problem}, source=${m.from}, destination=${m.to}`, problem === "bad source" ? "NOT_FOUND" : problem.startsWith("destination ") ? "WOULD_OVERWRITE" : "INVALID_ARGUMENT");
    }
    this.refuseNested(this.moves.filter((m) => !m.carried));
  }

  private refuseNested(queue: readonly Move[]): void {
    const named = new Set(queue.map((m) => m.from));
    for (const { from } of queue) {
      for (let s = from.indexOf("/"); s > 0; s = from.indexOf("/", s + 1)) {
        if (named.has(from.slice(0, s))) throw fatal(`cannot move both '${from}' and its parent directory '${from.slice(0, s)}'`);
      }
    }
  }

  /** Why a move is not possible; null when it is, "" when it is left out for another reason. */
  private check(m: Move, queue: Move[]): BStr | null {
    const { ix, o } = this;
    const { from, to } = m;
    const src = this.lstat(from);
    const entry = ix.get(from);
    if (!src) {
      if (entry) {
        if (!entry.skipWorktree) return "bad source";
        if (!o.sparse) return this.leaveOut(from);
        if ((this.lstat(to) || ix.get(to)) && !o.force) return "destination exists";
        m.absent = true;
        return this.claim(m);
      }
      if (!this.sparseDir(from)) return "bad source";
      if (!this.absentSource) return "not under version control";
      this.expand(m, queue);
      return "";
    }
    if (to.startsWith(from) && (to.length === from.length || to[from.length] === "/")) return "can not move directory into itself";
    if (isDir(src.mode)) {
      if (this.lstat(to)) return "destination already exists";
      if (entry) {
        if (!isGitlink(entry.mode)) throw fatal(`Directory ${from} is in index and no submodule?`);
        if (!gitmodulesClean(ix, this.wt)) throw fatal("Please stage your changes to .gitmodules or stash them to proceed");
        checkGitFile(this.repo, from);
        m.kind = "submodule";
        const git = this.lstat(`${from}/.git`);
        if (git && !isDir(git.mode)) m.gitDir = populatedGitDir(this.repo, from) ?? undefined;
      } else {
        if (!this.expand(m, queue)) return "source directory is empty";
        m.kind = "directory";
        return null;
      }
    } else if (!entry) return ix.unmerged() && ix.stages(from).some(Boolean) ? "conflicted" : "not under version control";
    else {
      const dst = this.lstat(to);
      if (dst) {
        if (!o.force) return "destination exists";
        if (!isReg(dst.mode) && !isLnk(dst.mode)) return "Cannot overwrite";
        if (o.verbose) this.repo.ctx.warning(`overwriting '${to}'`);
      }
    }
    // Where a submodule goes is not looked at: moving it fails if there is no such directory.
    if (to.endsWith("/") && m.kind !== "submodule") return "destination directory does not exist";
    return this.claim(m);
  }

  private claim(m: Move): BStr | null {
    const { ix, o } = this;
    if (!o.sparse) {
      const out = [m.from, m.to].filter((p) => this.patterns && !this.patterns.includes(p));
      if (out.length) return this.leaveOut(...out);
    } else if (this.leaving && ix.get(m.to)?.skipWorktree && !o.force) return "destination exists in the index";
    if (this.targets.has(m.to)) return "multiple sources for the same target";
    this.targets.add(m.to);
    return m.carried || m.absent || this.leaving || m.kind === "submodule" ? null : this.parentProblem(m.to);
  }

  private parentProblem(to: BStr): BStr | null {
    for (let s = to.indexOf("/"); s > 0; s = to.indexOf("/", s + 1)) {
      const st = this.lstat(to.slice(0, s));
      if (!st) return "destination directory does not exist";
      if (isLnk(st.mode)) return "destination is beyond a symbolic link";
      if (!isDir(st.mode)) return "destination is not a directory";
    }
    return null;
  }

  private leaveOut(...paths: BStr[]): "" {
    for (const p of paths) this.outside.add(p);
    return "";
  }

  /** Queue what the index holds below a directory. */
  private expand(m: Move, queue: Move[]): boolean {
    const dir = m.from + "/";
    const list = this.ix.under(m.from);
    let last = "";
    for (const e of list) {
      if (e.path === last) continue;
      last = e.path;
      queue.push({ from: e.path, to: `${m.to.replace(/\/$/, "")}/${e.path.slice(dir.length)}`, carried: true, absent: false, kind: "file" });
    }
    return list.length > 0;
  }

  reportOutside(): boolean {
    reportSparse(this.repo, [...this.outside]);
    return this.outside.size > 0;
  }

  run(): void {
    const { repo, ix, wt, o, dirty } = this;
    const { ctx } = repo;
    const left: BStr[] = [];
    const failed: BStr[] = [];
    let modules = false;
    for (const m of this.moves) {
      if (m.carried && failed.some((d) => m.from.startsWith(d))) continue;
      if (o.verbose || o.dryRun) ctx.out(`Renaming ${m.from} to ${m.to}\n`);
      if (o.dryRun) continue;
      if (this.leaving && m.kind === "directory") {
        left.push(m.from);
        continue;
      }
      if (!m.absent && this.leaving ? this.staysOnDisk(m) : !m.carried && !m.absent) {
        if (this.leaving) mkdirs(ctx.fs, dirname(wt.abs(m.to)));
        try {
          ctx.fs.rename(wt.abs(m.from.replace(/\/$/, "")), wt.abs(m.to.replace(/\/$/, "")));
        } catch (e) {
          if (o.skip) {
            failed.push(m.from + "/");
            continue;
          }
          throw fatal(`renaming '${m.from}' to '${m.to}' failed: ${strerror(e)}`);
        }
      }
      if (m.kind === "submodule") {
        if (m.gitDir !== undefined) reconnect(repo, m.to, m.gitDir);
        if (renameInGitmodules(repo, m.from, m.to)) modules = true;
      }
      if (m.kind === "directory") continue;
      this.renameEntry(m);
    }
    for (const d of left) removeEmpty(ctx.fs, wt.abs(d));
    wt.refresh(ix, { paths: (p) => this.moved.has(p) });
    if (modules) stageGitmodules(ix, wt);
    if (dirty.length) {
      ctx.err(`The following paths have been moved outside the\nsparse-checkout definition but are not sparse due to local\nmodifications.\n${dirty.map((p) => p + "\n").join("")}`);
      advise(ctx, repo.config, "updateSparsePath", `To correct the sparsity of these paths, do the following:\n* Use "git add --sparse <paths>" to update the index\n* Use "git sparse-checkout reapply" to apply the sparsity rules`);
    }
  }

  /** Leaving the sparse checkout: a clean file is taken off the disk, a changed one is moved. */
  private staysOnDisk(m: Move): boolean {
    const { ix, wt } = this;
    const e = ix.get(m.from);
    if (m.kind === "submodule") return true;
    if (e && wt.isModified(ix, e)) {
      this.dirty.push(m.to);
      return true;
    }
    this.repo.ctx.fs.unlink(wt.abs(m.from));
    m.absent = true;
    return false;
  }

  private renameEntry(m: Move): void {
    const { ix, wt } = this;
    const old = ix.get(m.from);
    if (!old) return;
    const e = { ...old, path: m.to, fsmonitorValid: false };
    ix.remove(m.from);
    if (!this.rules.ok(m.to, e.mode)) return void this.repo.ctx.error(`invalid path '${m.to}'`);
    ix.add(e, { replace: true });
    if (this.leaving) e.skipWorktree = m.absent;
    else if (m.absent && this.patterns?.includes(m.to)) {
      e.skipWorktree = false;
      wt.checkout(e, { force: true, refreshStat: false });
    }
    if (!m.absent) this.moved.add(m.to);
  }
}

function removeEmpty(fs: FileSystem, dir: BStr): boolean {
  let empty = true;
  for (const e of fs.readdir(dir)) if (e.kind !== "dir" || !removeEmpty(fs, `${dir}/${e.name}`)) empty = false;
  if (empty) fs.rmdir(dir);
  return empty;
}
