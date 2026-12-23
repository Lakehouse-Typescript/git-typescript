import type { Context } from "../context.js";
import { isFolded, type Index, type IndexEntry } from "../index/index.js";
import { MODE_EXEC, MODE_FILE, modeType } from "../objects/tree.js";
import { S_IFDIR, S_IFLNK, S_IFMT, S_IFREG, type Stat } from "../platform/types.js";
import type { Repository } from "../repository.js";
import { submodules } from "../submodule/modules.js";
import { checkDotGit } from "../submodule/repo.js";
import { advise, adviceOn } from "../util/advice.js";
import type { BStr } from "../util/bytes.js";
import { fatal, GitError, isErrno, strerror } from "../util/errors.js";
import { PathRules } from "../util/path-safety.js";
import { Ignore } from "./ignore.js";
import type { Pathspec } from "./pathspec.js";
import { loadSparse, type SparsePatterns } from "./sparse.js";
import type { Refreshed, WorkTree } from "./worktree.js";

/** Taking the state of files into the index. */

export interface StageOptions {
  verbose?: boolean;
  dryRun?: boolean;
  /** Report files that cannot be added and go on. */
  ignoreErrors?: boolean;
  /** Only note that new files will be added. */
  intent?: boolean;
  /** Keep entries whose files are gone. */
  keepRemoved?: boolean;
  /** Also touch entries outside of the sparse checkout. */
  sparse?: boolean;
  /** Take submodules that are set to be ignored. */
  force?: boolean;
  /** Say something when a repository is added that is no submodule yet. */
  warnEmbedded?: boolean;
}

export class Stager {
  /** Some file could not be added. */
  failed = false;
  private readonly patterns: SparsePatterns | null;
  private readonly rules: PathRules;
  private warned = false;

  constructor(
    private readonly repo: Repository,
    private readonly ix: Index,
    private readonly wt: WorkTree,
    private readonly o: StageOptions,
  ) {
    this.patterns = o.sparse ? null : loadSparse(repo);
    this.rules = new PathRules(repo.config);
  }

  /** Whether an entry or file is outside of the part that is checked out. */
  outside(path: BStr, e: IndexEntry | null = null): boolean {
    if (this.o.sparse) return false;
    return e?.skipWorktree === true || (this.patterns !== null && !this.patterns.includes(path));
  }

  private say(what: "add" | "remove", path: BStr): void {
    if (this.o.verbose || this.o.dryRun) this.repo.ctx.out(`${what} '${path}'\n`);
  }

  /** Bring tracked files up to date: `add -u`, `commit -a`. */
  changes(spec: Pathspec | null, opts: { only?: (path: BStr) => boolean } = {}): void {
    const { ix, wt } = this;
    const list: IndexEntry[] = [];
    let last: BStr | null = null;
    for (const e of ix.rowsFor(spec)) {
      if (isFolded(e) || e.path === last || (e.stage === 0 && e.assumeValid)) continue;
      last = e.path;
      if (this.outside(e.path, e) || (spec && !spec.selects(e)) || (opts.only && !opts.only(e.path))) continue;
      list.push(e);
    }
    for (const e of list) {
      if (wt.isKnown(ix, e)) continue;
      let shut = false;
      const st = wt.lstat(e.path, (why) => {
        shut = true;
        this.repo.ctx.err(`${e.path}: ${why}\n`);
      });
      if (shut) continue;
      const link = modeType(e.mode) === "commit";
      if (!st && e.skipWorktree) continue;
      if (!st || (st.mode & S_IFMT) === S_IFDIR) {
        const there = st !== null && (link || wt.gitlinkHead(e.path) !== null);
        if (!there) {
          if (this.o.keepRemoved) {
            if (e.stage !== 0) throw missing(e.path);
            continue;
          }
          if (!this.o.dryRun) ix.remove(e.path);
          this.say("remove", e.path);
          continue;
        }
        if (link) checkDotGit(this.repo, e.path);
        if (link && e.stage === 0 && !e.intentToAdd && (wt.gitlinkHead(e.path) ?? e.oid) === e.oid) continue;
        if (link && submodules(this.repo).byPath(e.path)?.ignore === "all" && !this.insists(e.path, spec)) continue;
      } else if (e.stage === 0 && !e.intentToAdd && wt.isFresh(ix, e, st)) continue;
      this.guard(e.path, () => this.record(e.path), "updating files failed");
    }
  }

  /** Whether a submodule that is set to be ignored is taken all the same: it has to be named, and forced. */
  private insists(path: BStr, spec: Pathspec | null): boolean {
    if (!spec?.items.some((it) => !it.exclude && it.plain && it.match.replace(/\/$/, "") === path)) return false;
    if (this.o.force) return true;
    const { ctx, config } = this.repo;
    advise(ctx, config, "addIgnoredFile", `Skipping submodule due to ignore=all: ${path}\nUse --force if you really want to add the submodule.`);
    return false;
  }

  /** Add files and repositories (with a trailing slash) that are not tracked. */
  files(paths: readonly BStr[]): void {
    const fresh: IndexEntry[] = [];
    for (const p of paths) this.file(p, fresh);
    this.ix.addMany(fresh);
  }

  private file(path: BStr, into: IndexEntry[]): void {
    this.guard(path, () => {
      const dir = path.endsWith("/");
      const bare = dir ? path.slice(0, -1) : path;
      if (dir && !this.o.intent) this.wt.addableHead(bare, path);
      if (dir && this.o.warnEmbedded) this.embedded(bare);
      this.record(bare, dir, into);
    }, "adding files failed");
  }

  /** Clean every tracked file again, whatever its stat data says. */
  renormalize(spec: Pathspec | null): void {
    for (const e of this.o.sparse ? [...this.ix.entries] : [...this.ix.rows]) {
      if (e.stage !== 0 || modeType(e.mode) === "commit" || this.outside(e.path, e) || (spec && !spec.selects(e))) continue;
      this.guard(e.path, () => {
        const st = this.wt.lstat(e.path);
        if (!st) throw missing(e.path);
        if (this.o.intent) return this.say("add", e.path);
        const fresh = this.wt.entryFor(this.ix, e.path, st, { write: !this.o.dryRun, renormalize: true });
        if (!this.o.dryRun) this.ix.add(fresh);
        this.say("add", e.path);
      }, "updating files failed");
    }
  }

  private record(path: BStr, dir = false, into: IndexEntry[] | null = null): void {
    const { ix, wt, o } = this;
    const st = wt.lstat(path, (why) => this.repo.ctx.err(`${path}: ${why}\n`));
    if (!st) return;
    const put = (e: IndexEntry): void => void (into ? into.push(e) : ix.add(e));
    const old = ix.get(path);
    if (!o.dryRun && !ix.has(path) && !this.rules.ok(path, wt.modeFor(st))) {
      this.repo.ctx.error(`invalid path '${path}'`);
      throw new GitError("INVALID_ARGUMENT", `unable to add '${path}' to index`);
    }
    if (o.intent) {
      if (old === null && !o.dryRun) put(wt.entryFor(ix, path, st, { intent: true }));
      if (!old?.intentToAdd) this.say("add", path + (dir && o.dryRun ? "/" : ""));
      return;
    }
    const e = wt.entryFor(ix, path, st, { write: !o.dryRun });
    const same = old !== null && old.oid === e.oid && old.mode === e.mode && !old.intentToAdd;
    if (!o.dryRun) put(e);
    if (!same) this.say("add", path + (dir && o.dryRun ? "/" : ""));
  }

  private guard(path: BStr, run: () => void, summary: BStr): void {
    try {
      run();
    } catch (e) {
      if (!(e instanceof GitError) || e.code === "FATAL" || e.code === "CONFIG_INVALID") throw e;
      this.repo.ctx.error(e.message);
      if (e.code !== "INVALID_ARGUMENT") this.repo.ctx.error(`unable to index file '${path}'`);
      if (!this.o.ignoreErrors) throw fatal(summary);
      this.failed = true;
    }
  }

  private embedded(path: BStr): void {
    const { ctx, config } = this.repo;
    ctx.warning(`adding embedded git repository: ${path}`);
    if (this.warned || !adviceOn(ctx, config, "addEmbeddedRepo")) return;
    this.warned = true;
    advise(
      ctx,
      config,
      "addEmbeddedRepo",
      `You've added another git repository inside your current repository.
Clones of the outer repository will not contain the contents of
the embedded repository and will not know how to obtain it.
If you meant to add a submodule, use:

	git submodule add <url> ${path}

If you added this path by mistake, you can remove it from the
index with:

	git rm --cached ${path}

See "git help submodule" for more information.`,
    );
  }

  /** Set or clear the executable bit of the selected entries. */
  chmod(spec: Pathspec, on: boolean): void {
    const { ctx } = this.repo;
    for (const e of this.o.sparse ? this.ix.filesFor(spec) : this.ix.rows) {
      if (this.outside(e.path, e) || !spec.selects(e)) continue;
      if ((e.mode & S_IFMT) !== S_IFREG) {
        ctx.error(`cannot chmod ${on ? "+" : "-"}x '${e.path}'`);
        this.failed = true;
        continue;
      }
      const mode = on ? MODE_EXEC : MODE_FILE;
      if (e.mode === mode || this.o.dryRun) continue;
      e.mode = mode;
      this.ix.touch(e.path);
    }
  }
}

const missing = (path: BStr): GitError => fatal(`unable to stat '${path}': No such file or directory`);

/** Refuse to work from a directory where a submodule belongs that is not there. */
export function refuseEmptySubmodule(ix: Index, prefix: BStr): void {
  for (let s = prefix.indexOf("/"); s > 0; s = prefix.indexOf("/", s + 1)) {
    const e = ix.get(prefix.slice(0, s));
    if (e && modeType(e.mode) === "commit") throw fatal(`in unpopulated submodule '${e.path}'`);
  }
}

/** Refuse paths that lead through a symbolic link or into a submodule. */
export function refuseDetours(ix: Index, wt: WorkTree, spec: Pathspec): void {
  for (const it of spec.items) {
    if (it.implied) continue;
    const path = it.match;
    for (let s = path.indexOf("/"); s > 0 && s < path.length - 1; s = path.indexOf("/", s + 1)) {
      const e = ix.get(path.slice(0, s));
      if (e && modeType(e.mode) === "commit") throw fatal(`Pathspec '${it.original}' is in submodule '${e.path}'`);
    }
    for (let s = path.indexOf("/"); s > 0; s = path.indexOf("/", s + 1)) {
      const st = wt.repo.ctx.fs.lstat(wt.abs(path.slice(0, s)));
      if (!st) break;
      if ((st.mode & S_IFMT) === S_IFLNK) throw fatal(`pathspec '${it.original}' is beyond a symbolic link`);
    }
  }
}

/** Ignored files and directories that a pathspec names outright, or that hold what it names. */
export function ignoredByName(repo: Repository, ix: Index, wt: WorkTree, spec: Pathspec): BStr[] {
  const out = new Set<BStr>();
  const ignore = new Ignore(repo, { standard: true, index: () => ix });
  const find = (dir: BStr, rest: BStr, icase: boolean): void => {
    const s = rest.indexOf("/");
    const name = s < 0 ? rest : rest.slice(0, s);
    if (name === "" || name === ".git") return;
    for (const real of icase ? wt.namesLike(dir, name) : [name]) {
      const path = dir + real;
      const st = wt.lstat(path, (why) => repo.ctx.err(`${path}: ${why}\n`));
      if (!st) continue;
      const isDir = (st.mode & S_IFMT) === S_IFDIR;
      if (s >= 0 && !isDir) continue;
      const tracked = ix.has(path);
      if (tracked && (s < 0 || modeType(ix.get(path)?.mode ?? 0) === "commit")) continue;
      if (ignore.ignored(path, isDir)) {
        // Below a directory that replaced a tracked file nothing is said.
        if (!tracked) out.add(path);
      } else if (s >= 0 && !spec.excludes(path)) find(path + "/", rest.slice(s + 1), icase);
    }
  };
  for (const it of spec.items) if (!it.implied) find("", it.lead, it.icase);
  return [...out].sort((a, b) => (a < b ? -1 : 1));
}

/**
 * Tell how files differ after a refresh. Without a `header` only unmerged
 * paths are named, in the plumbing form.
 */
export function reportRefresh(ctx: Context, ix: Index, r: Refreshed, header: BStr | null): void {
  if (header === null) {
    ctx.out(r.unmerged.map((p) => `${p}: needs merge\n`).join(""));
    return;
  }
  const lines: [BStr, string][] = [];
  const typed = new Set(r.typed);
  for (const p of r.unmerged) lines.push([p, "U"]);
  for (const p of r.missing) lines.push([p, "D"]);
  for (const p of r.modified) lines.push([p, ix.get(p)?.intentToAdd ? "A" : typed.has(p) ? "T" : "M"]);
  if (!lines.length) return;
  lines.sort((a, b) => (a[0] < b[0] ? -1 : 1));
  ctx.out(`${header}\n${lines.map(([p, l]) => `${l}\t${p}\n`).join("")}`);
}

/** Tell which paths were left alone because they lie outside of the sparse checkout. */
export function reportSparse(repo: Repository, paths: readonly BStr[]): void {
  if (!paths.length) return;
  const { ctx, config } = repo;
  ctx.err(`The following paths and/or pathspecs matched paths that exist
outside of your sparse-checkout definition, so will not be
updated in the index:
${paths.map((p) => p + "\n").join("")}`);
  advise(ctx, config, "updateSparsePath", `If you intend to update such entries, try one of the following:
* Use the --sparse option.
* Disable or modify the sparsity rules.`);
}
