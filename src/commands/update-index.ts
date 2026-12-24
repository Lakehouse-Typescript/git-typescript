import type { Invocation } from "../cli/command.js";
import { isCompletionRequest, isUsageRequest, Options } from "../cli/options.js";
import { makeEntry, newUntrackedCache, splitSetting, untrackedPlace, untrackedSetting, type Index, type IndexEntry } from "../index/index.js";
import { MODE_EXEC, MODE_FILE, MODE_GITLINK, MODE_LINK, MODE_TREE, modeType } from "../objects/tree.js";
import { isDir, S_IFDIR, S_IFGITLINK, S_IFMT, S_IFLNK, S_IFREG, type Stat } from "../platform/types.js";
import { bin, isHex, type BStr } from "../util/bytes.js";
import { ExitError, fatal, GitError, isErrno, strerror } from "../util/errors.js";
import type { LockFile } from "../util/lock.js";
import { PathRules } from "../util/path-safety.js";
import { freshMonitor, monitorSetting } from "../worktree/fsmonitor.js";
import { monitorFailure, monitorObstacle } from "../fsmonitor/place.js";
import { testDirectoryTimes } from "../worktree/mtime-test.js";
import { unquoteC } from "../util/quote.js";
import { DiffOptions } from "../diff/options.js";
import { diffTreeIndex } from "../diff/compare.js";
import { pathArgument, pathList } from "../worktree/arguments.js";
import { Pathspec } from "../worktree/pathspec.js";
import { WorkTree } from "../worktree/worktree.js";

export function updateIndex(c: Invocation): number {
  return new Updater(c).run();
}

const MARKS = ["assumeValid", "skipWorktree", "fsmonitorValid"] as const;
type Mark = (typeof MARKS)[number];

/** Any mode stands for one that the index knows. */
function givenMode(mode: number): number {
  if (mode === MODE_TREE) return mode;
  switch (mode & S_IFMT) {
    case S_IFLNK: return MODE_LINK;
    case S_IFDIR: case S_IFGITLINK: return MODE_GITLINK;
    default: return mode & 0o100 ? MODE_EXEC : MODE_FILE;
  }
}

class Updater {
  private loaded: Index | null = null;
  private files: WorkTree | null = null;
  private readonly rules: PathRules;
  private quiet = false;
  private ignoreSubmodules = false;
  private add = false;
  private replace = false;
  private removeMissing = false;
  private unmerged = false;
  private ignoreMissing = false;
  private keepSkipped = false;
  private infoOnly = false;
  private forceRemove = false;
  private verbose = false;
  private nul = false;
  private chmod: "+" | "-" | null = null;
  private readonly marks = new Map<Mark, boolean>();
  private version: number | null = null;
  private split: boolean | null = null;
  /** The index is written in one piece, even if it was split. */
  private whole = false;
  private untrackedCache: "on" | "off" | "test" | "force" | null = null;
  private fsmonitor: boolean | null = null;
  private forceWrite = false;
  private failed = false;
  /** The option just read, when it deals with what comes after it. */
  private last: "stdin" | "index-info" | "cacheinfo" | "unresolve" | "again" | null = null;

  constructor(private readonly c: Invocation) {
    this.rules = new PathRules(c.repo.config);
  }

  private get ix(): Index {
    if (!this.loaded) {
      this.loaded = this.c.repo.readIndex();
      this.loaded.skipWorktreeUpdated = true;
    }
    return this.loaded;
  }

  /** Not every use of the command needs a work tree. */
  private get wt(): WorkTree {
    return (this.files ??= new WorkTree(this.c.repo, () => this.ix));
  }

  private options(): Options {
    const mark = (m: Mark, on: boolean) => () => void this.marks.set(m, on);
    const o: Options = new Options(this.c.ctx, ["git update-index [<options>] [--] [<file>...]"])
      .flag("q", "continue refresh even when index needs update", () => (this.quiet = true))
      .bool("ignore-submodules", "refresh: ignore submodules", (v) => (this.ignoreSubmodules = v))
      .bool("add", "do not ignore new files", (v) => (this.add = v))
      .bool("replace", "let files replace directories and vice-versa", (v) => (this.replace = v))
      .bool("remove", "notice files missing from worktree", (v) => (this.removeMissing = v))
      .bool("unmerged", "refresh even if index contains unmerged entries", (v) => (this.unmerged = v))
      .flag("refresh", "refresh stat information", () => this.refresh(false))
      .flag("really-refresh", "like --refresh, but ignore assume-unchanged setting", () => this.refresh(true))
      .flag("cacheinfo", "add the specified entry to the index", () => (this.last = "cacheinfo"), { hint: "<mode>,<object>,<path>" })
      .str("chmod", "(+|-)x", "override the executable bit of the listed files", (v) => {
        if (v !== "+x" && v !== "-x") throw o.fail(`option 'chmod' expects "+x" or "-x"`);
        this.chmod = v[0] as "+" | "-";
      }, { noNeg: true, hint: "(+|-)x" })
      .flag("assume-unchanged", 'mark files as "not changing"', mark("assumeValid", true))
      .flag("no-assume-unchanged", "clear assumed-unchanged bit", mark("assumeValid", false))
      .flag("skip-worktree", 'mark files as "index-only"', mark("skipWorktree", true))
      .flag("no-skip-worktree", "clear skip-worktree bit", mark("skipWorktree", false))
      .bool("ignore-skip-worktree-entries", "do not touch index-only entries", (v) => (this.keepSkipped = v))
      .bool("info-only", "add to index only; do not add content to object database", (v) => (this.infoOnly = v))
      .bool("force-remove", "remove named paths even if present in worktree", (v) => (this.forceRemove = v))
      .flag("z", "with --stdin: input lines are terminated by null bytes", () => (this.nul = true))
      .flag("stdin", "read list of paths to be updated from standard input", () => (this.last = "stdin"))
      .flag("index-info", "add entries from standard input to the index", () => (this.last = "index-info"))
      .flag("unresolve", "repopulate stages #2 and #3 for the listed paths", () => (this.last = "unresolve"))
      .flag("g,again", "only update entries that differ from HEAD", () => (this.last = "again"))
      .bool("ignore-missing", "ignore files missing from worktree", (v) => (this.ignoreMissing = v))
      .bool("verbose", "report actions to standard output", (v) => (this.verbose = v))
      .flag("clear-resolve-undo", "(for porcelains) forget saved unresolved conflicts", () => this.ix.clearUndo())
      .int("index-version", "n", "write index in this format", (v) => (this.version = v))
      .bool("show-index-version", "report on-disk index format version", (v) => (this.version = v ? -1 : 0))
      .bool("split-index", "enable or disable split index", (v) => (this.split = v))
      .bool("untracked-cache", "enable/disable untracked cache", (v) => (this.untrackedCache = v ? "on" : "off"))
      .bool("test-untracked-cache", "test if the filesystem supports untracked cache", (v) => (this.untrackedCache = v ? "test" : "off"))
      .bool("force-untracked-cache", "enable untracked cache without testing the filesystem", (v) => (this.untrackedCache = v ? "force" : "off"))
      .bool("force-write-index", "write out the index even if is not flagged as changed", (v) => (this.forceWrite = v))
      .bool("fsmonitor", "enable or disable file system monitor", (v) => (this.fsmonitor = v))
      .flag("fsmonitor-valid", "mark files as fsmonitor valid", mark("fsmonitorValid", true))
      .flag("no-fsmonitor-valid", "clear fsmonitor valid bit", mark("fsmonitorValid", false));
    return o;
  }

  run(): number {
    const { c } = this;
    const { ctx, repo } = c;
    const { args } = c;
    const o = this.options();
    if (isUsageRequest(args.slice(0, 1)) || isCompletionRequest(args)) o.parse(args);
    const { ix } = this;
    let lock: LockFile | null = null;
    let lockError: unknown = null;
    try {
      lock = repo.lockIndex();
    } catch (e) {
      lockError = e;
    }
    using fresh = repo.newObjects();
    this.fresh = fresh;
    try {
      let plain = false;
      for (let i = 0; i < args.length; i++) {
        const a = args[i]!;
        if (plain || a === "-" || a[0] !== "-") {
          repo.enterWorkTree();
          this.update(pathArgument(repo, a));
          continue;
        }
        if (a === "--") {
          plain = true;
          continue;
        }
        this.last = null;
        const n = o.tryOne(args, i);
        if (n < 0 && a[1] === "h") throw o.helpFor({});
        if (n < 0) throw o.usageError(a.startsWith("--") ? `unknown option '${a.slice(2)}'` : `unknown switch '${a[1]}'`);
        i = n;
        if (this.last === "cacheinfo") i = this.cacheInfo(o, args, i);
        else if (this.last === "unresolve" || this.last === "again") {
          this.failed = false;
          const rest = args.slice(i + 1);
          if (this.last === "again") this.again(rest);
          else for (const p of rest) ix.unresolve(repo.toRepoPath(p));
          break;
        } else if (this.last !== null) {
          if (i + 1 < args.length) throw o.fail(`option '${this.last}' must be the last argument`);
          if (this.last === "stdin") this.fromStdin();
          else this.indexInfo();
        }
      }
      fresh.finish();
      // Nothing else is done after this one.
      if (this.untrackedCache === "test") return testDirectoryTimes(repo) ? 0 : 1;
      this.settings();
      this.setSplitIndex();
      this.setUntrackedCache();
      this.setFsmonitor();
      if (ix.changed || ix.cacheChanged || this.forceWrite) {
        if (!lock) {
          if (this.quiet && this.refreshed) return 128;
          throw lockError;
        }
        ix.writeTo(lock, { failure: "Unable to write new index file" });
      }
      return this.failed ? 1 : 0;
    } finally {
      lock?.rollback();
      void ctx;
    }
  }

  private setUntrackedCache(): void {
    const { ix, c, untrackedCache: how } = this;
    const { ctx, repo } = c;
    if (how === null) return;
    const usual = untrackedSetting(repo.config);
    const on = how !== "off";
    if (usual === !on) {
      const [state, verb] = on ? ["false", "enable"] : ["true", "disable"];
      ctx.warning(`core.untrackedCache is set to ${state}; remove or change it, if you really want to ${verb} the untracked cache`);
    }
    if (!on) ix.untracked = null;
    else if (!ix.untracked?.places.includes(untrackedPlace(repo))) ix.untracked = newUntrackedCache(repo);
    ix.changed = true;
    this.say(on ? `Untracked cache enabled for '${repo.requireWorkTree()}'` : "Untracked cache disabled");
  }

  private setFsmonitor(): void {
    const { ix, c, fsmonitor: on } = this;
    const { ctx, repo } = c;
    if (on === null) return;
    const set = monitorSetting(repo) !== null;
    const obstacle = on && set && (repo.workTree === null || monitorSetting(repo) === true) ? monitorObstacle(repo) : null;
    if (obstacle !== null) throw monitorFailure(obstacle);
    if (on && !set) ctx.warning("core.fsmonitor is unset; set it if you really want to enable fsmonitor");
    if (!on && set && repo.workTree !== null) ctx.warning("core.fsmonitor is set; remove it if you really want to disable fsmonitor");
    const had = ix.monitor !== null;
    ix.askMonitor();
    if (on ? had && ix.monitor?.complete : !had) return;
    ix.monitor = on ? (ix.monitor ?? freshMonitor(repo)) : null;
    ix.changed = true;
  }

  private settings(): void {
    const { ix, c } = this;
    if (this.version !== null && this.version < 0) c.ctx.out(`${ix.version}\n`);
    else if (this.version !== null && this.version !== 0) {
      if (this.version < 2 || this.version > 4) throw fatal(`index-version ${this.version} not in range: 2..4`);
      if (this.verbose) c.ctx.out(`index-version: was ${ix.version}, set to ${this.version}\n`);
      if (ix.version !== this.version) ix.changed = this.whole = true;
      ix.version = this.version;
    }
  }

  private setSplitIndex(): void {
    const { ix, c, split: on } = this;
    if (on !== null) {
      if (splitSetting(c.repo) === !on) {
        const [state, verb] = on ? ["false", "enable"] : ["true", "disable"];
        c.ctx.warning(`core.splitIndex is set to ${state}; remove or change it, if you really want to ${verb} split index`);
      }
      if (on && ix.sparse) throw fatal("cannot use split index with a sparse index");
      if (on || ix.split) ix.changed = true;
      ix.split = on ? { shared: null } : null;
    }
    if (this.whole) ix.split = null;
  }

  private fresh: { finish(): void } | null = null;
  private say(text: BStr): void {
    if (!this.verbose) return;
    // Whoever named the path may look at the object right away.
    if (this.last !== "stdin") this.fresh?.finish();
    this.c.ctx.out(text + "\n");
  }

  // ---- one path

  private update(path: BStr): void {
    const { ctx, repo } = this.c;
    const { ix } = this;
    let st: Stat | null = null;
    if (this.marks.size === 0 && !this.forceRemove && path !== "") {
      try {
        st = ctx.fs.lstat(repo.abs(path));
      } catch (e) {
        if (!isErrno(e, "EACCES")) throw e;
        ctx.error(`lstat("${path}"): ${strerror(e)}`);
        throw fatal(`Unable to process path ${path}`);
      }
    }
    if (!this.rules.ok(path, st?.mode ?? 0)) ctx.err(`Ignoring path ${path}\n`);
    else if (this.marks.size) {
      // One mark per run, whatever was asked for.
      const m = MARKS.find((x) => this.marks.has(x))!;
      this.mark(path, m, this.marks.get(m)!);
    } else if (this.forceRemove) {
      ix.remove(path);
      this.say(`remove '${path}'`);
    } else this.stage(path, st);
    if (this.chmod !== null) this.setExecutable(path, this.chmod);
  }

  /** Record what the file looks like now. */
  private stage(path: BStr, st: Stat | null): void {
    const { ctx } = this.c;
    const { ix, wt } = this;
    const e = ix.get(path);
    const failed = (why: BStr): never => {
      ctx.error(why);
      throw fatal(`Unable to process path ${path}`);
    };
    if (wt.beyondLink(path)) failed(`'${path}' is beyond a symbolic link`);
    if (e?.skipWorktree) {
      if (this.removeMissing && !this.keepSkipped) ix.remove(path);
    } else if (!st) {
      if (!this.removeMissing) failed(`${path}: does not exist and --remove not passed`);
      ix.remove(path);
    } else if (isDir(st.mode)) this.directory(path, st, failed);
    else this.file(path, st, failed);
    this.say(`add '${path}'`);
  }

  private mark(path: BStr, m: Mark, on: boolean): void {
    const e = this.ix.get(path);
    if (!e) throw fatal(`Unable to mark file ${path}`);
    if ((e[m] ?? false) === on) return;
    e[m] = on;
    this.ix.changed = true;
  }

  private directory(path: BStr, st: Stat, failed: (why: BStr) => never): void {
    const { ix, wt } = this;
    const e = ix.get(path);
    if (e) {
      if (modeType(e.mode) === "commit") {
        if (wt.gitlinkHead(path) === null) return;
      } else {
        if (!this.removeMissing) failed(`${path}: is a directory - add files inside instead`);
        ix.remove(path);
        return;
      }
    } else {
      if (ix.hasDir(path)) failed(`${path}: is a directory - add individual files instead`);
      if (wt.gitlinkHead(path) === null) failed(`${path}: is a directory - add files inside instead`);
    }
    this.file(path, st, failed);
  }

  private file(path: BStr, st: Stat, failed: (why: BStr) => never): void {
    const { ix, wt } = this;
    const old = ix.get(path);
    const kind = st.mode & S_IFMT;
    if (kind !== S_IFREG && kind !== S_IFLNK && !isDir(st.mode)) failed(`${path}: unsupported file type`);
    if (old && wt.isUnchanged(ix, { ...old, upToDate: false }, st)) return;
    let e: IndexEntry;
    try {
      e = wt.entryFor(ix, path, st, { write: !this.infoOnly });
    } catch (err) {
      if (!(err instanceof GitError) || err.code === "FATAL" || err.code === "CONFIG_INVALID") throw err;
      return failed(err.message);
    }
    if (this.c.repo.config.bool("core.ignorestat", false)) e.assumeValid = true;
    this.insert(e, failed);
  }

  private insert(e: IndexEntry, failed: (why: BStr) => never): void {
    const { ix } = this;
    const known = ix.has(e.path);
    if (!known && !this.add) failed(`${e.path}: cannot add to the index - missing --add option?`);
    if (ix.add(e, { replace: this.replace })) return;
    this.c.ctx.error(`'${e.path}' appears as both a file and as a directory`);
    failed(`${e.path}: cannot add to the index - missing --add option?`);
  }

  private setExecutable(path: BStr, how: "+" | "-"): void {
    const e = this.ix.get(path);
    if (!e || (e.mode & S_IFMT) !== S_IFREG) throw fatal(`git update-index: cannot chmod ${how}x '${path}'`);
    this.ix.add({ ...e, mode: how === "+" ? 0o100755 : 0o100644, upToDate: false, fsmonitorValid: false });
    this.say(`chmod ${how}x '${path}'`);
  }

  // ---- lists

  private fromStdin(): void {
    this.c.repo.enterWorkTree();
    for (const p of pathList(bin(this.c.ctx.stdin.readAll()), this.nul)) this.update(pathArgument(this.c.repo, p));
  }

  private indexInfo(): void {
    const { ctx, repo } = this.c;
    // Something between the mode and the id, such as the type that ls-tree prints, does not matter.
    const form = new RegExp(`^([0-7]+) (?:[^]* )?([0-9a-fA-F]{${repo.algo.hexsz}})(?: ([0-3]))?$`);
    const lines = bin(ctx.stdin.readAll()).split(this.nul ? "\0" : "\n");
    if (lines[lines.length - 1] === "") lines.pop();
    for (const line of lines) {
      const bad = (): Error => fatal(`malformed index info ${line}`);
      const tab = line.indexOf("\t");
      const m = tab < 0 ? null : form.exec(line.slice(0, tab));
      if (!m) throw bad();
      const mode = parseInt(m[1]!, 8);
      const oid = m[2]!.toLowerCase();
      const stage = Number(m[3] ?? 0);
      let path = line.slice(tab + 1);
      if (!this.nul && path[0] === '"') {
        const q = unquoteC(path);
        if (!q) throw fatal("git update-index: bad quoting of path name");
        path = q.value;
      }
      if (!this.rules.ok(path, mode) || (mode === MODE_TREE && !path.endsWith("/"))) {
        ctx.err(`Ignoring path ${path}\n`);
        continue;
      }
      if (mode === 0) this.ix.remove(path);
      else {
        this.ix.add(makeEntry(path, givenMode(mode), oid, stage));
        this.say(`add '${path}'`);
      }
    }
  }

  private cacheInfo(o: Options, args: readonly BStr[], i: number): number {
    const { repo, ctx } = this.c;
    const bad = (): ExitError => o.fail("option 'cacheinfo' expects <mode>,<sha1>,<path>");
    let mode: BStr;
    let oid: BStr;
    let path: BStr;
    let end = i + 1;
    const m = /^([0-7]+),([0-9a-fA-F]+),([^]*)$/.exec(args[i + 1] ?? "");
    if (m && m[2]!.length === repo.algo.hexsz) [, mode, oid, path] = m as unknown as [BStr, BStr, BStr, BStr];
    else {
      if (i + 3 >= args.length) throw bad();
      [mode, oid, path] = [args[i + 1]!, args[i + 2]!, args[i + 3]!];
      const wrong = !/^[0-7]+$/.test(mode) ? mode : !isHex(oid) || oid.length !== repo.algo.hexsz ? oid : null;
      if (wrong !== null) throw fatal(`git update-index: --cacheinfo cannot add ${wrong}`);
      end = i + 3;
    }
    const n = parseInt(mode, 8);
    const cannot = (): Error => fatal(`git update-index: --cacheinfo cannot add ${path}`);
    if (path === "" || n === MODE_TREE || !this.rules.ok(path, n)) {
      ctx.error(`Invalid path '${path}'`);
      throw cannot();
    }
    this.insert(makeEntry(path, givenMode(n), oid.toLowerCase()), (why) => {
      ctx.error(why);
      throw cannot();
    });
    this.say(`add '${path}'`);
    return end;
  }

  /** Update what an earlier call has already staged. */
  private again(args: readonly BStr[]): void {
    const { repo } = this.c;
    const { ix } = this;
    repo.enterWorkTree();
    const spec = Pathspec.parse(repo, args, { preferCwd: true });
    const head = repo.head();
    const tree = head === null ? null : repo.peelTo(head, "tree");
    const opts = new DiffOptions(repo);
    opts.recursive = true;
    const staged = diffTreeIndex(repo, tree, ix, null, opts, { cached: true });
    for (const p of staged) {
      const path = p.two.path;
      if (p.two.mode === 0 || !ix.get(path) || !spec.matches(path)) continue;
      this.update(path);
    }
  }

  // ---- refreshing

  private refreshed = false;
  private refresh(really: boolean): void {
    this.c.repo.enterWorkTree();
    const { ix, wt } = this;
    this.refreshed = true;
    const before = ix.changed;
    ix.changed = false;
    const r = wt.refresh(ix, { ignoreValid: really });
    // Times that are too close to the index get out of the way by writing it again.
    if (ix.rows.some((e) => wt.isRacy(ix, e))) ix.changed = true;
    if (ix.changed) this.whole = true;
    ix.changed ||= before;
    const links = new Set<BStr>();
    if (this.ignoreSubmodules) for (const e of ix.rows) if (modeType(e.mode) === "commit") links.add(e.path);
    const lines: { path: BStr; what: string }[] = [];
    const note = (list: readonly BStr[], what: string): void => {
      for (const path of list) if (!links.has(path)) lines.push({ path, what });
    };
    if (!this.quiet) note(r.modified, "needs update");
    if (!this.quiet && !this.ignoreMissing) note(r.missing, "needs update");
    if (!this.unmerged) note(r.unmerged, "needs merge");
    if (lines.length) this.failed = true;
    lines.sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0));
    this.c.ctx.out(lines.map((l) => `${l.path}: ${l.what}\n`).join(""));
  }
}
