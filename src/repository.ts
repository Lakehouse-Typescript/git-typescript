import { graphUsable, openCommitGraph, type CommitGraph } from "./commit-graph/graph.js";
import { Config, parseBool, type IncludeContext } from "./config/config.js";
import { checkStorageSettings } from "./config/check.js";
import { ConfigFile } from "./config/edit.js";
import { fetchOnDemand, fetchPromised, promisorRemotes } from "./transport/lazy-fetch.js";
import type { Context } from "./context.js";
import { identFor, type Ident, type IdentOptions } from "./ident.js";
import { encodeCommit, parseCommit, parseCommitLinks, parseTag, type CommitData } from "./objects/commit.js";
import { hasWorktreeConfig } from "./format.js";
import type { HashAlgo, ObjectType, Oid } from "./objects/hash.js";
import { alternateEntries } from "./objects/alternates.js";
import { ObjectDatabase, type OdbOptions } from "./objects/odb.js";
import { BaseCache } from "./objects/pack.js";
import { findTreeEntry, parseTree, TOO_DEEP, type TreeEntry } from "./objects/tree.js";
import { BigFiles } from "./packs/big-files.js";
import { S_IFDIR, S_IFMT } from "./platform/types.js";
import { FilesBackend, type FilesBackendOptions } from "./refs/files.js";
import { openReftable } from "./refs/reftable.js";
import type { RefBackend, RefHook } from "./refs/backend.js";
import { RefStore } from "./refs/store.js";
import { absentLayout, globalSources, loadSources, setup, type Layout, type SetupOptions } from "./setup.js";
import { adviceOn } from "./util/advice.js";
import { toHex, trimEndBytes, type BStr } from "./util/bytes.js";
import { ExitError, fatal, GitError, isErrno, strerror } from "./util/errors.js";
import { isDirectory, readText } from "./util/fsutil.js";
import { basename, isAbs, isInside, join, normalizeAbs, relative, resolve } from "./util/paths.js";
import { hookExists } from "./hook-list.js";
import { awaitHook, runHook, type HookOptions } from "./hooks.js";
import { Index, wantsFolding } from "./index/index.js";
import { noticePresentFiles } from "./index/present.js";
import { LockFile } from "./util/lock.js";
import { followMonitor } from "./worktree/fsmonitor.js";
import { WorkTree } from "./worktree/worktree.js";

/** What history walks need to know about a commit. */
export interface CommitNode {
  readonly oid: Oid;
  readonly tree: Oid;
  /** Parents after grafts, replacements and shallow cuts. */
  readonly parents: readonly Oid[];
  readonly date: number;
  /** Topological level from the commit-graph; 0 when unknown. */
  readonly generation: number;
  /** Always higher than that of the parents: the corrected date if the commit-graph has it, or else the level; 0 when unknown. */
  readonly order: number;
}

const GRAFT_ADVICE = `Support for <GIT_DIR>/info/grafts is deprecated
and will be removed in a future Git version.

Please use "git replace --convert-graft-file"
to convert the grafts into replace refs.

Turn this message off by running
"git config set advice.graftFileDeprecated false"`;

const noWorkTree = (): GitError => fatal("this operation must be run in a work tree", "INVALID_ARGUMENT");

export class Repository {
  readonly gitDir: BStr;
  readonly commonDir: BStr;
  readonly workTree: BStr | null;
  readonly algo: HashAlgo;

  constructor(
    readonly ctx: Context,
    readonly layout: Layout,
  ) {
    this.gitDir = layout.gitDir;
    this.commonDir = layout.commonDir;
    this.workTree = layout.workTree;
    this.algo = layout.algo;
  }

  /** Find the repository around ctx.cwd. */
  static discover(ctx: Context, opts?: SetupOptions & { gently?: false }): Repository;
  static discover(ctx: Context, opts: SetupOptions): Repository | null;
  static discover(ctx: Context, opts: SetupOptions = {}): Repository | null {
    const l = setup(ctx, opts);
    return l ? new Repository(ctx, l) : null;
  }

  /** Stands in where there is no repository, for commands that only show how they are used. */
  static absent(ctx: Context): Repository {
    return new Repository(ctx, absentLayout(ctx));
  }

  /** The same repository in another context. */
  withContext(ctx: Context): Repository {
    return new Repository(ctx, this.layout);
  }
  /** The same repository as a program with more environment variables would see it. */
  withEnv(env: Record<string, BStr>): Repository {
    return this.withContext(this.ctx.derive({ env: { ...this.ctx.env, ...env } }));
  }

  get bare(): boolean {
    return this.layout.bare;
  }
  /** Directory we were started in, relative to the work tree and ending in "/", or "". */
  get prefix(): BStr {
    return this.layout.prefix ?? "";
  }

  // ---- paths

  /** File in the git directory, sent to the common directory where worktrees share it. */
  gitPath(p: BStr): BStr {
    if (this.gitDir === this.commonDir) return `${this.gitDir}/${p}`;
    return `${isShared(p) ? this.commonDir : this.gitDir}/${p}`;
  }
  /** The same path the way git prints it, e.g. ".git/index". */
  shownGitPath(p: BStr): BStr {
    return this.show(this.gitPath(p));
  }
  get shownCommonDir(): BStr {
    return this.ctx.env["GIT_COMMON_DIR"] || (this.commonDir === this.gitDir ? this.layout.shownGitDir : this.commonDir);
  }
  show(abs: BStr): BStr {
    if (isInside(this.gitDir, abs)) {
      const rest = abs.slice(this.gitDir.length + 1);
      const g = this.layout.shownGitDir;
      return rest === "" ? g : g === "." ? rest : `${g}/${rest}`;
    }
    return abs;
  }
  /** Where relative names in the environment start: at the top of the files, or where the user is when there are none. */
  get workDir(): BStr {
    return this.workTree !== null && this.layout.prefix !== null ? this.workTree : this.ctx.cwd;
  }
  private entered = false;
  /** Where a command looks for files: outside of the work tree, one that does not need it looks around the user. */
  get filesRoot(): BStr | null {
    return this.workTree === null || this.entered ? this.workTree : this.workDir;
  }
  /** A file in complaints about it, where those of a bare repository start with "./". */
  showFile(abs: BStr): BStr {
    const index = this.ctx.env["GIT_INDEX_FILE"];
    if (index && abs === this.indexPath) return index;
    const s = this.show(abs);
    return s !== abs && this.layout.shownGitDir === "." ? `./${s}` : s;
  }
  /** Absolute path of a file named relative to the work tree. */
  abs(path: BStr): BStr {
    return `${this.requireWorkTree()}/${path}`;
  }
  /** Ends commands that need files, when the work tree does not exist. */
  enterWorkTree(): BStr {
    const top = this.requireWorkTree();
    if (!isDirectory(this.ctx.fs, top)) throw noWorkTree();
    this.entered = true;
    return top;
  }
  requireWorkTree(): BStr {
    if (this.layout.muddled) throw fatal("unable to set up work tree using invalid config", "INVALID_ARGUMENT");
    if (this.workTree === null) throw noWorkTree();
    return this.workTree;
  }
  /** Work-tree path for something the user typed in ctx.cwd; throws when it lies outside. */
  toRepoPath(arg: BStr): BStr {
    const top = this.requireWorkTree();
    const p = this.tryRepoPath(arg);
    if (p !== null) return p;
    this.refuseLost(arg);
    throw fatal(`${arg}: '${arg}' is outside repository at '${top}'`, "INVALID_ARGUMENT");
  }
  tryRepoPath(arg: BStr): BStr | null {
    const top = this.requireWorkTree();
    const base = join(top, this.prefix);
    let abs = isAbs(arg) ? normalizeAbs(arg) : normalizeAbs(`${base}/${arg}`);
    if (!isInside(top, abs) && isAbs(arg)) {
      // The work tree may be reached through a symlink.
      const parts = abs.split("/");
      for (let i = parts.length; i > 0; i--) {
        const lead = parts.slice(0, i).join("/") || "/";
        try {
          if (this.ctx.fs.realpath(lead) === top) {
            abs = join(top, parts.slice(i).join("/"));
            break;
          }
        } catch {
          // keep shortening
        }
      }
    }
    if (!isInside(top, abs)) return null;
    const p = abs.slice(top === "/" ? 1 : top.length + 1);
    return arg.endsWith("/") && p !== "" ? p + "/" : p;
  }
  /** Complain when a directory on the way to an absolute path is not there. */
  refuseLost(path: BStr): void {
    if (!isAbs(path)) return;
    let at = "";
    const parts = path.split(/\/+/).slice(1);
    for (const [i, name] of parts.entries()) {
      if (name === "." || name === "") continue;
      if (name === "..") {
        at = at.slice(0, at.lastIndexOf("/"));
        continue;
      }
      const next = `${at}/${name}`;
      try {
        at = this.ctx.fs.realpath(next);
      } catch (e) {
        if (i === parts.length - 1 && isErrno(e, "ENOENT")) return;
        throw fatal(`Invalid path '${next}': ${strerror(e)}`, "INVALID_ARGUMENT");
      }
      if (at === "/") at = "";
    }
  }
  /** Repo path the way the user sees it from their directory. */
  relPath(path: BStr): BStr {
    if (this.prefix === "") return path;
    const name = path.replace(/\/$/, "");
    const here = this.prefix.slice(0, -1);
    if (name === here) return "./";
    const r = relative("/" + here, "/" + name);
    return name === path ? r : r + "/";
  }

  // ---- configuration

  private cfg: Config | null = null;
  get config(): Config {
    return (this.cfg ??= this.loadConfig());
  }
  /** Read the files again after they changed. */
  reloadConfig(): void {
    this.cfg = null;
    this.shared = undefined;
  }
  /** The repository's own settings file, for changing it. Call `reloadConfig` afterwards. */
  get configFile(): ConfigFile {
    return new ConfigFile(this.ctx, this.configPath, this.show(this.configPath), { config: () => this.config });
  }
  get configPath(): BStr {
    return this.commonDir + "/config";
  }
  get worktreeConfigEnabled(): boolean {
    return hasWorktreeConfig(this.layout);
  }

  /** What decides about conditional includes. */
  get includeContext(): IncludeContext {
    return { gitDir: this.gitDir, gitDirAlias: this.aliasOfGitDir(), workTree: this.workTree, branch: () => this.branchForConfig() };
  }

  /** A ".git" in the current directory, seen through the links that led the user's shell there. */
  private aliasOfGitDir(): BStr | null {
    const { fs, env, cwd } = this.ctx;
    const pwd = env["PWD"];
    const shown = this.layout.shownGitDir;
    if (!pwd || pwd === cwd || isAbs(shown) || !isAbs(pwd) || this.prefix !== "") return null;
    const a = fs.stat(pwd);
    const b = fs.stat(cwd);
    return a && b && a.ino === b.ino && a.dev === b.dev ? join(pwd, shown) : null;
  }

  /** Read every configuration file, following includes unless told otherwise. */
  loadConfig(includes = true): Config {
    const inc = includes ? this.includeContext : null;
    const c = new Config();
    const sources: { scope: "system" | "global" | "local" | "worktree"; path: BStr; shown: BStr }[] = [
      ...globalSources(this.ctx, this.workDir),
      { scope: "local", path: this.configPath, shown: this.show(this.configPath) },
    ];
    if (this.worktreeConfigEnabled) {
      const p = this.gitDir + "/config.worktree";
      sources.push({ scope: "worktree", path: p, shown: this.show(p) });
    }
    c.base = this.workTree;
    loadSources(this.ctx, c, sources, inc, true);
    return c;
  }

  private branchForConfig(): BStr | null {
    if (this.layout.refFormat === "files" && this.layout.refPayload === null) {
      const t = readText(this.ctx.fs, this.gitDir + "/HEAD");
      const m = t && /^ref:\s*refs\/heads\/([^\n]*)/.exec(t);
      return m ? trimEndBytes(m[1]!) : null;
    }
    const s = this.refs.symref("HEAD");
    return s?.startsWith("refs/heads/") ? s.slice(11) : null;
  }

  // ---- shared repositories

  private shared: number | undefined;
  /** 0 when umask decides, otherwise the permission bits to add (or, when negative, the exact mode). */
  get sharedMode(): number {
    if (this.shared !== undefined) return this.shared;
    const e = this.config.entry("core.sharedrepository");
    this.shared = e ? parseSharedMode(e.value) : 0;
    return this.shared;
  }
  /** Use these permissions whatever the configuration says. */
  set sharedMode(mode: number) {
    this.shared = mode;
  }
  adjustShared(path: BStr, isDirectory: boolean): void {
    adjustMode(this.ctx, path, isDirectory, this.sharedMode);
  }

  // ---- objects

  private db: ObjectDatabase | null = null;
  private big: BigFiles | null = null;
  get objectDir(): BStr {
    const o = this.ctx.env["GIT_OBJECT_DIRECTORY"];
    return o ? this.ctx.abs(o) : resolve(this.commonDir, this.layout.objectPayload ?? "objects");
  }
  get odb(): ObjectDatabase {
    if (!this.db) {
      const { ctx } = this;
      this.checkStorage();
      const level = this.config.int("core.loosecompression") ?? this.config.int("core.compression") ?? 1;
      const db = new ObjectDatabase(ctx.platform, this.objectDir, this.algo, {
        looseLevel: level,
        ...this.looseSafety(),
        adjust: (p, d) => this.adjustShared(p, d),
        onError: (m) => ctx.error(m),
        onWarning: (m) => ctx.warning(m),
        multiPackIndex: this.config.bool("core.multipackindex", true),
        shownDir: ctx.env["GIT_OBJECT_DIRECTORY"] || (this.commonDir === this.gitDir ? `${this.layout.shownGitDir}/objects` : undefined),
        cwd: this.top,
        fetchMissing: (oids) => (this.promisorFetch ?? fetchOnDemand)(this, oids),
      });
      const alt = ctx.env["GIT_ALTERNATE_OBJECT_DIRECTORIES"];
      if (alt) db.extraAlternates = [...alternateEntries(alt, ":")];
      if (!ctx.env["GIT_NO_REPLACE_OBJECTS"] && this.config.bool("core.usereplacerefs", true)) db.replacements = () => this.replaceMap();
      this.db = db;
      ctx.hold(db);
    }
    return this.db;
  }
  private storageChecked = false;
  /** Complain about impossible settings for objects and the index. The first use of either does this too. */
  checkStorage(): void {
    if (this.storageChecked) return;
    this.storageChecked = true;
    checkStorageSettings(this.ctx, this.config);
  }
  skipStorageCheck(): void {
    this.storageChecked = true;
  }
  get bigFiles(): BigFiles {
    return (this.big ??= new BigFiles(this));
  }
  /** Content stored from here on is kept only once `finish` is called: a command that fails leaves nothing behind. */
  newObjects(): { finish(): void } & Disposable {
    const groups = [this.odb.group(), this.bigFiles.begin()];
    const drop = (): void => groups.splice(0).forEach((g) => g[Symbol.dispose]());
    const forget = this.ctx.onExit(drop);
    return {
      finish: () => groups.forEach((g) => g.finish()),
      [Symbol.dispose]: () => {
        drop();
        forget();
      },
    };
  }
  /** Where commands run once the repository is found: the top of the work tree, or a bare repository itself. */
  get top(): BStr {
    const { prefix, explicit, workTree, gitDir } = this.layout;
    return prefix !== null && workTree !== null ? workTree : explicit ? this.ctx.cwd : gitDir;
  }

  /** Another way to get objects that a partial clone left out than running `git fetch`. True to look again. */
  promisorFetch: ((repo: Repository, oids: Oid[]) => boolean) | null = null;
  /** Promisor remotes that a server named in this run and we agreed to use. */
  readonly acceptedPromisors: BStr[] = [];

  /** Get objects that are about to be needed in one go, as far as they are missing here. */
  prefetch(oids: Iterable<Oid>): void {
    const missing = [...new Set(oids)].filter((o) => !this.odb.has(o, true));
    if (missing.length) fetchPromised(this, missing);
  }

  /** Whether objects may be missing because a remote promised to deliver them on demand. */
  get partial(): boolean {
    return this.acceptedPromisors.length > 0 || promisorRemotes(this).length > 0;
  }

  /** Whether nothing may be deleted, because others use our objects without telling. */
  get precious(): boolean {
    const { extensions } = this.layout;
    return extensions.has("preciousobjects") && parseBool(extensions.get("preciousobjects")!) === true;
  }

  private replacements: Map<Oid, Oid> | null = null;
  get replaceBase(): BStr {
    const b = this.ctx.env["GIT_REPLACE_REF_BASE"];
    return b ? (b.endsWith("/") ? b : b + "/") : "refs/replace/";
  }
  private replaceMap(): Map<Oid, Oid> {
    if (!this.replacements) {
      const m = (this.replacements = new Map<Oid, Oid>());
      const base = this.replaceBase;
      for (const r of this.refs.list(base)) {
        const from = r.name.slice(r.name.lastIndexOf("/") + 1);
        if (from.length === this.algo.hexsz && /^[0-9a-f]+$/.test(from) && r.oid) m.set(from, r.oid);
        else this.ctx.warning(`bad replace ref name: ${from}`);
      }
    }
    return this.replacements;
  }
  /** From now on see objects as they are stored, not what refs/replace puts in their place. Whatever is kept or handed out has to be complete that way. */
  seeStored(): void {
    this.odb.replacements = null;
    this.nodes.clear();
  }
  forgetReplacements(): void {
    this.replacements = null;
    this.nodes.clear();
  }

  /**
   * How new loose objects are made safe. There is no way here to only start
   * the writing, which core.fsyncMethod=batch wants for all but the last, so
   * these are flushed like others.
   */
  private looseSafety(): Pick<OdbOptions, "harden" | "hardenAll"> {
    if (!this.fsyncs("loose-object")) return {};
    const { ctx } = this;
    if (this.config.get("core.fsyncmethod")?.toLowerCase() !== "batch") return { harden: (fd) => ctx.sync(fd) };
    ctx.trace.data("fsync", "note", "core.fsyncMethod = batch is unsupported on this platform");
    return {
      harden: (fd, many) => {
        if (many) ctx.trace.count("fsync", "writeout-only");
        ctx.sync(fd);
      },
      hardenAll: () => {
        const path = `${this.objectDir}/bulk_fsync_${toHex(ctx.platform.randomBytes(4))}`;
        const fd = ctx.fs.open(path, "wx", 0o600);
        try {
          ctx.sync(fd);
        } finally {
          ctx.fs.close(fd);
          ctx.fs.unlink(path);
        }
      },
    };
  }

  fsyncs(component: string): boolean {
    const v = this.config.get("core.fsync");
    let on = new Set(["pack", "pack-metadata", "commit-graph"]);
    const groups: Record<string, string[]> = {
      objects: ["loose-object", "pack"],
      "derived-metadata": ["pack-metadata", "commit-graph"],
      committed: ["loose-object", "pack"],
      added: ["loose-object", "pack", "index"],
      all: ["loose-object", "pack", "pack-metadata", "commit-graph", "index", "reference"],
    };
    if (this.ctx.env["GIT_TEST_FSYNC"] === "0" || this.ctx.env["GIT_TEST_FSYNC"] === "false") return false;
    for (const w of (v ?? "").split(",").map((x) => x.trim()).filter(Boolean)) {
      if (w === "none") on = new Set();
      else if (w.startsWith("-")) for (const g of groups[w.slice(1)] ?? [w.slice(1)]) on.delete(g);
      else for (const g of groups[w] ?? [w]) on.add(g);
    }
    if (this.config.bool("core.fsyncobjectfiles")) on.add("loose-object");
    return on.has(component);
  }

  // ---- refs

  private refStore: RefStore | null = null;
  get refs(): RefStore {
    return (this.refStore ??= this.openRefs(this.gitDir));
  }

  /** Where shared refs are kept. */
  get refDir(): BStr {
    const { refPayload } = this.layout;
    return refPayload === null ? this.commonDir : resolve(this.commonDir, refPayload);
  }

  /** Refs as seen from another worktree of this repository. */
  openRefs(gitDir: BStr): RefStore {
    const { refPayload, refFormat } = this.layout;
    const base = this.refDir;
    const own = refPayload === null ? gitDir : gitDir === this.commonDir ? base : `${base}/worktrees/${basename(gitDir)}`;
    return new RefStore(this.refBackend(refFormat, own, base), {
      algo: this.algo,
      identity: () => {
        const i = this.reflogIdent();
        return { who: `${i.name} <${i.email}>`, time: i.date.time, tz: i.date.tz };
      },
      pseudoRef: ({ kind, worktree, name }) => {
        const dir = kind === "current" ? gitDir : kind === "other" ? `${this.commonDir}/worktrees/${worktree}` : this.commonDir;
        return readText(this.ctx.fs, `${dir}/${name}`);
      },
      typeOf: (oid) => this.odb.typeOf(oid),
      quarantined: this.ctx.env["GIT_QUARANTINE_PATH"] !== undefined,
      hook: this.refHook,
      hooked: () => this.hasHook("reference-transaction"),
      complain: (message) => this.ctx.error(message),
    });
  }

  private readonly refHook: RefHook = (state, lines) => {
    const r = runHook(this, "reference-transaction", [state], { stdin: lines });
    return r === null || r === 0;
  };

  /** Storage for refs in the given place. */
  refBackend(format: "files" | "reftable", gitDir: BStr, commonDir: BStr): RefBackend {
    const { ctx } = this;
    const o: FilesBackendOptions = {
      ctx,
      gitDir,
      commonDir,
      algo: this.algo,
      show: (p: BStr) => this.show(p),
      shouldLog: (n: BStr) => this.shouldLog(n),
      checkSettings: () => {
        this.shouldLog("HEAD");
        this.config.bool("core.prefersymlinkrefs");
        if (format === "files") this.config.int("core.filesreflocktimeout");
      },
      lockTimeout: () => this.config.int("core.filesreflocktimeout", 100),
      packedLockTimeout: () => this.config.int("core.packedrefstimeout", 1000),
      hook: this.refHook,
      exists: (r: { name: BStr; oid: Oid }) => {
        if (this.odb.has(r.oid)) return true;
        ctx.error(`${r.name} does not point to a valid object!`);
        return false;
      },
      peel: (oid: Oid) => this.peelTag(oid, "exact"),
      adjust: (p: BStr, d: boolean) => this.adjustShared(p, d),
      fsync: false,
      symlinks: () => this.config.bool("core.prefersymlinkrefs", false),
    };
    return format === "reftable" ? openReftable(o, this) : new FilesBackend({ ...o, fsync: this.db !== null && this.fsyncs("reference") });
  }

  private shouldLog(name: BStr): boolean {
    const v = this.config.entry("core.logallrefupdates");
    if (v) {
      if (v.value?.toLowerCase() === "always") return true;
      if (!this.config.bool("core.logallrefupdates")) return false;
    } else if (this.bare) {
      return false;
    }
    return name === "HEAD" || /^refs\/(heads|remotes|notes)\//.test(name);
  }

  // ---- people

  ident(role: "author" | "committer", opts?: IdentOptions): Ident {
    return identFor(this.ctx, this.config, role, opts);
  }
  reflogIdent(): Ident {
    return identFor(this.ctx, this.config, "committer", { strict: false });
  }

  // ---- typed object access

  private readonly nodes = new Map<Oid, CommitNode>();
  private graph: CommitGraph | null | undefined = undefined;
  /** The stored links between commits, unless they are switched off or not to be trusted. */
  get commitGraph(): CommitGraph | null {
    if (this.graph === undefined) {
      this.graph = this.config.bool("core.commitgraph", true) && graphUsable(this) ? openCommitGraph(this) : null;
      if (this.graph) this.ctx.hold(this.graph);
    }
    return this.graph;
  }
  /** Look for the commit-graph again when it is needed next. */
  resetCommitGraph(): void {
    this.graph?.close();
    this.graph = undefined;
  }
  /** From here on commits themselves are read. */
  withoutCommitGraph(): void {
    this.resetCommitGraph();
    this.graph = null;
    this.nodes.clear();
  }
  /** The commit-graph's idea of a commit; it can know some that are gone. */
  private storedNode(oid: Oid): CommitNode | null {
    const n = this.commitGraph?.get(oid) ?? null;
    if (!n || !this.ctx.envBool("GIT_COMMIT_GRAPH_PARANOIA", false) || this.odb.has(oid)) return n;
    this.ctx.error(`commit ${oid} exists in commit-graph but not in the object database`);
    return null;
  }
  private graftMap: Map<Oid, Oid[]> | null = null;

  get graftFile(): BStr {
    const e = this.ctx.env["GIT_GRAFT_FILE"];
    return e ? this.ctx.abs(e) : this.gitPath("info/grafts");
  }
  /** Whether to tell users of a graft file that there is something better. */
  graftAdvice = true;

  /** Parent overrides from info/grafts and the shallow file. */
  get grafts(): Map<Oid, Oid[]> {
    return this.readGrafts();
  }
  /** Whoever looks at a commit hears about old graft files this way. */
  private readGrafts(): Map<Oid, Oid[]> {
    if (!this.graftMap) {
      this.graftMap = new Map();
      const { ctx } = this;
      const g = readText(ctx.fs, this.graftFile);
      if (g !== null && this.graftAdvice && adviceOn(ctx, this.config, "graftFileDeprecated")) ctx.hint(GRAFT_ADVICE);
      this.addGrafts(g ?? "");
      for (const c of this.shallow) this.graftMap.set(c, []);
    }
    return this.graftMap;
  }
  /** More commits with other parents, as lines of "commit parent ...". */
  addGrafts(text: BStr): void {
    const { ctx, grafts, algo } = this;
    for (const l of text.split("\n")) {
      if (l === "" || l.startsWith("#")) continue;
      const [c, ...p] = trimEndBytes(l).split(" ");
      if (![c!, ...p].every((x) => x.length === algo.hexsz && /^[0-9a-f]+$/.test(x))) ctx.error(`bad graft data: ${l}`);
      else if (grafts.has(c!)) ctx.error(`duplicate graft data: ${l}`);
      else grafts.set(c!, p);
    }
  }
  /** Let grafted commits have their real parents as well. */
  addTrueParents(): void {
    for (const [oid, parents] of this.grafts) {
      const o = this.shallow.has(oid) ? null : this.odb.tryRead(oid);
      if (o?.type === "commit") this.grafts.set(oid, [...new Set([...parents, ...parseCommitLinks(o.data, this.algo, oid).parents])]);
    }
  }

  private shallowSet: Set<Oid> | null = null;
  get shallowPath(): BStr {
    const e = this.ctx.env["GIT_SHALLOW_FILE"];
    return e ? this.ctx.abs(e) : this.commonDir + "/shallow";
  }
  /** Commits whose parents were cut off by a shallow clone. */
  get shallow(): Set<Oid> {
    if (!this.shallowSet) {
      const e = this.ctx.env["GIT_SHALLOW_FILE"];
      const t = e === "" ? null : readText(this.ctx.fs, this.shallowPath);
      this.shallowSet = new Set((t ?? "").split("\n").filter((l) => l !== ""));
      for (const s of this.shallowSet) if (!/^[0-9a-f]{40,64}$/.test(s)) throw fatal(`bad shallow line: ${s}`);
    }
    return this.shallowSet;
  }
  resetGrafts(): void {
    this.graftMap = null;
    this.shallowSet = null;
    this.resetCommitGraph();
    this.recentCommits = null;
    this.nodes.clear();
  }

  private recentCommits: BaseCache | null = null;
  /** From now on commits that are walked over are kept for a while, because they will be shown or searched. */
  keepCommits(): void {
    this.recentCommits ??= new BaseCache(16 << 20);
  }

  /** Commit links for walking; null when the object is missing. */
  tryNode(oid: Oid): CommitNode | null {
    const have = this.nodes.get(oid);
    if (have) return have;
    const graft = this.grafts.get(oid);
    let node: CommitNode | null = null;
    if (!graft) node = this.storedNode(oid);
    if (!node) {
      const o = this.odb.tryRead(oid);
      if (!o) return null;
      if (o.type !== "commit") throw new GitError("OBJECT_TYPE_MISMATCH", `object ${oid} is a ${o.type}, not a commit`);
      this.recentCommits?.put(oid, o);
      const l = parseCommitLinks(o.data, this.algo, oid);
      node = { oid, tree: l.tree, parents: graft ?? l.parents, date: l.date, generation: 0, order: 0 };
    }
    this.nodes.set(oid, node);
    return node;
  }
  /** The same, without asking a promisor for what is missing. */
  localNode(oid: Oid): CommitNode | null {
    return this.nodes.has(oid) || this.odb.has(oid, true) ? this.tryNode(oid) : null;
  }
  /** A commit that was read before. */
  knownNode(oid: Oid): CommitNode | null {
    return this.nodes.get(oid) ?? null;
  }
  /** `child` is the commit that names this one as its parent. */
  node(oid: Oid, child: Oid = oid): CommitNode {
    const n = this.tryNode(oid);
    if (n) return n;
    this.ctx.error(`Could not read ${oid}`);
    throw fatal(`Failed to traverse parents of commit ${child}`, "OBJECT_NOT_FOUND");
  }

  commit(oid: Oid): CommitData {
    return parseCommit(this.commitBytes(oid), oid);
  }
  commitBytes(oid: Oid): Uint8Array {
    this.readGrafts();
    const o = this.recentCommits?.get(oid) ?? this.odb.tryRead(oid);
    // Walks go on without the object where the commit-graph has the links.
    if (!o && this.nodes.has(oid)) throw fatal(`cannot read commit object ${oid}`, "OBJECT_NOT_FOUND");
    return (o?.type === "commit" ? o : this.odb.read(oid, "commit")).data;
  }
  /** Whether a directory is nested deeper than we go, to be safe from trees made to break us. */
  tooDeep(dir: BStr): boolean {
    const max = (this.maxDepth ??= this.config.int("core.maxtreedepth", 2048));
    if (dir.length <= max) return false;
    let depth = dir.endsWith("/") ? 0 : 1;
    for (let i = dir.indexOf("/"); i >= 0; i = dir.indexOf("/", i + 1)) depth++;
    return depth > max;
  }
  refuseDepth(dir: BStr): void {
    if (!this.tooDeep(dir)) return;
    this.ctx.error(TOO_DEEP);
    throw new ExitError(128);
  }
  private maxDepth: number | undefined;
  tree(oid: Oid): TreeEntry[] {
    if (oid === this.algo.emptyTree) return [];
    return parseTree(this.odb.read(oid, "tree").data, this.algo);
  }
  /** What a tree has under a name. */
  entry(tree: Oid, name: BStr): TreeEntry | null {
    return tree === this.algo.emptyTree ? null : findTreeEntry(this.odb.read(tree, "tree").data, this.algo, name);
  }
  blob(oid: Oid): Uint8Array {
    return this.odb.read(oid, "blob").data;
  }

  /** Follow tags once per level; null when `oid` is not a tag. A tag may have the type of its target wrong: "exact" gives null for those. */
  peelTag(oid: Oid, care?: "complain" | "exact"): Oid | null {
    let cur = oid;
    let said: BStr | null = null;
    for (;;) {
      const i = this.odb.tryInfo(cur);
      if (care && said !== null && said !== i?.type) {
        if (i) this.ctx.error(`object ${cur} is a ${said}, not a ${i.type}`);
        if (care === "exact") return null;
      }
      if (!i || i.type !== "tag") return said === null ? null : cur;
      const tag = parseTag(this.odb.read(cur, "tag").data, cur);
      cur = tag.object;
      said = tag.type;
    }
  }

  /** Peel to a type: tags to their target, commits to their tree. Null when impossible. */
  peelTo(oid: Oid, want: ObjectType, lenient = false): Oid | null {
    let cur = oid;
    for (;;) {
      const o = this.odb.tryInfo(cur);
      if (!o) {
        if (want === "commit" && this.storedNode(cur)) return cur;
        // Being damaged is worse than being gone: reading says so and ends the command.
        if (!lenient && this.odb.has(cur, true)) this.odb.tryRead(cur);
        return null;
      }
      if (o.type === "commit") this.readGrafts();
      if (o.type === want) return cur;
      if (o.type === "tag") cur = parseTag(this.odb.read(cur, "tag").data, cur).object;
      else if (o.type === "commit" && want === "tree") return this.commit(cur).tree;
      else return null;
    }
  }

  /** Entry at a path inside a tree-ish, or null. */
  treeEntry(treeish: Oid, path: BStr): TreeEntry | null {
    let tree = this.peelTo(treeish, "tree");
    if (tree === null) return null;
    if (path === "") return { mode: S_IFDIR, name: "", oid: tree };
    const parts = path.replace(/\/$/, "").split("/");
    for (let i = 0; ; i++) {
      const e = this.entry(tree, parts[i]!);
      if (!e) return null;
      if (i === parts.length - 1) return path.endsWith("/") && (e.mode & S_IFMT) !== S_IFDIR ? null : e;
      if ((e.mode & S_IFMT) !== S_IFDIR) return null;
      tree = e.oid;
    }
  }

  writeCommit(c: Parameters<typeof encodeCommit>[0]): Oid {
    return this.odb.write("commit", encodeCommit(c));
  }

  // ---- HEAD

  /** Commit checked out, or null on an unborn branch. */
  head(): Oid | null {
    return this.refs.oid("HEAD");
  }
  /** Full ref name of the current branch, or null when detached. */
  headRef(): BStr | null {
    const at = this.refs.resolve("HEAD");
    return at?.chain.length ? at.name : null;
  }

  // ---- index and hooks

  get indexPath(): BStr {
    const e = this.ctx.env["GIT_INDEX_FILE"];
    return e ? resolve(this.workDir, e) : this.gitDir + "/index";
  }
  /** The user knows that a sparse index had to be unfolded. */
  sparseHintGiven = false;
  /** Whether the command uses the index. Only then it may stand in for missing .gitattributes files. */
  usesIndex = false;
  readIndex(path = this.indexPath): Index {
    this.checkStorage();
    this.config.boolOrInt("index.threads");
    const ix = Index.read(this, path);
    this.usesIndex = true;
    followMonitor(this, ix);
    if (wantsFolding(this)) {
      if (!ix.sparse && ix.existed) ix.cacheChanged = true;
    } else ix.unfold();
    noticePresentFiles(this, ix);
    if (this.workTree !== null) {
      ix.beforeWrite = (x) => {
        if (x.rows.length || x.untracked) new WorkTree(this, () => x).markRacy(x);
      };
    }
    return ix;
  }
  /** Take the index lock before reading, for commands that will write. */
  lockIndex(timeoutMs = 0): LockFile {
    void this.sharedMode;
    return LockFile.take(this.ctx, this.indexPath, { timeoutMs });
  }

  hasHook(name: string): boolean {
    return this.ctx.canSpawn && hookExists({ ctx: this.ctx, config: this.config, repo: this }, name);
  }
  /** Run the hooks for an event while other things go on. */
  hook(name: string, args: BStr[] = [], opts: HookOptions = {}): Promise<number | null> {
    return awaitHook(this, name, args, opts);
  }

  close(): void {
    this.db?.close();
  }
}

const SHARED_DIRS = new Set(["branches", "common", "hooks", "info", "logs", "lost-found", "objects", "refs", "remotes", "rr-cache", "svn", "worktrees"]);
const SHARED_FILES = new Set(["config", "gc.pid", "packed-refs", "shallow"]);

/** Whether linked worktrees use the main repository's copy of a git-directory path. */
export function isShared(path: BStr): boolean {
  const p = path.replace(/\/{2,}/g, "/");
  const file = p.replace(/\.lock$/, "");
  if (SHARED_FILES.has(file)) return true;
  if (!SHARED_DIRS.has(file.split("/", 1)[0]!)) return false;
  return !/^(info\/sparse-checkout|logs\/HEAD|(logs\/)?refs\/(bisect|rewritten|worktree))(\/|$)/.test(file) || /\.lock\//.test(p);
}

/** Give a new file or directory the permissions of a shared repository; `shared` as from parseSharedMode. */
export function adjustMode(ctx: Context, path: BStr, isDirectory: boolean, shared: number): void {
  if (shared === 0) return;
  const st = ctx.fs.lstat(path);
  if (!st || (st.mode & S_IFMT) === 0o120000) return;
  let mode = st.mode & 0o7777;
  let tweak = Math.abs(shared);
  if (!(mode & 0o200)) tweak &= ~0o222;
  if (mode & 0o100) tweak |= (tweak & 0o444) >> 2;
  mode = shared < 0 ? (mode & ~0o777) | tweak : mode | tweak;
  if (isDirectory) mode |= ((mode & 0o444) >> 2) | 0o2000;
  if (mode !== (st.mode & 0o7777)) ctx.fs.chmod(path, mode);
}

export function parseSharedMode(v: BStr | null): number {
  if (v === null) return 0o660;
  const s = v.toLowerCase();
  if (s === "umask") return 0;
  if (s === "group") return 0o660;
  if (s === "all" || s === "world" || s === "everybody") return 0o664;
  if (/^0?[0-7]+$/.test(v)) {
    const n = parseInt(v, 8);
    if (n === 0) return 0;
    if (n === 1) return 0o660;
    if (n === 2) return 0o664;
    if ((n & 0o600) !== 0o600) throw fatal(`problem with core.sharedRepository filemode value (0${n.toString(8).padStart(3, "0")}).\nThe owner of files must always have read and write permissions.`, "CONFIG_INVALID");
    return -(n & 0o666);
  }
  if (["true", "yes", "on"].includes(s)) return 0o660;
  if (["false", "no", "off", ""].includes(s)) return 0;
  throw fatal(`bad boolean config value '${v}' for 'core.sharedrepository'`, "CONFIG_INVALID");
}
