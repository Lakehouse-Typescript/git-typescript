import type { ConfigEntry, ConfigSource, IncludeContext } from "./config/config.js";
import { Config, expandUser } from "./config/config.js";
import type { Context } from "./context.js";
import { isDir, isReg } from "./platform/types.js";
import { applyStorageEnv, hasWorktreeConfig, readFormat, type RefFormat, type RepositoryFormat } from "./format.js";
import type { HashAlgo } from "./objects/hash.js";
import { trimBytes, type BStr } from "./util/bytes.js";
import { fatal, GitError, strerror } from "./util/errors.js";
import { isDirectory, readText } from "./util/fsutil.js";
import { basename, dirname, isAbs, isInside, join, normalizeAbs, resolve } from "./util/paths.js";

/** Finding the repository: which git directory, which work tree, and where in it we stand. */

export interface Layout {
  /** Absolute paths. */
  gitDir: BStr;
  commonDir: BStr;
  workTree: BStr | null;
  /** Git directory as git would print it, seen from the top of the work tree. */
  shownGitDir: BStr;
  /** Current directory below the work tree, with a trailing slash; "" at the top; null when outside. */
  prefix: BStr | null;
  algo: HashAlgo;
  refFormat: RefFormat;
  /** Directory of the refs when it is not the common directory. */
  refPayload: BStr | null;
  /** Directory of the objects when it is not "objects". */
  objectPayload: BStr | null;
  bare: boolean;
  /** core.bare and core.worktree are both set, so there is no telling. */
  muddled: boolean;
  version: number;
  extensions: Map<BStr, BStr | null>;
  /** Found through GIT_DIR rather than by walking up. */
  explicit: boolean;
  /** Set when there is no repository at all. */
  absent?: true;
}

export function isGitDir(ctx: Context, dir: BStr): boolean {
  const { fs, env } = ctx;
  const head = fs.lstat(dir + "/HEAD");
  if (!head) return false;
  const type = head.mode & 0o170000;
  if (type === 0o120000) {
    if (!fs.readlink(dir + "/HEAD").startsWith("refs/")) return false;
  } else {
    const t = type === 0o100000 ? readText(fs, dir + "/HEAD") : null;
    if (t === null || !(/^ref:\s*refs\//.test(t) || /^[0-9a-f]{40}/i.test(t))) return false;
  }
  let common = dir;
  const c = env["GIT_COMMON_DIR"];
  if (c) common = ctx.abs(c);
  else {
    const t = readText(fs, dir + "/commondir");
    if (t !== null) common = normalizeAbs(join(dir, trimBytes(t)));
  }
  const objects = env["GIT_OBJECT_DIRECTORY"];
  if (objects ? !fs.access(ctx.abs(objects), 1) : !fs.access(common + "/objects", 1)) return false;
  return fs.access(common + "/refs", 1);
}

/** Target of a ".git" file. `null` when it is not one. */
export function readGitFile(ctx: Context, path: BStr, shown = path): BStr | null {
  const st = ctx.fs.stat(path);
  if (!st || (st.mode & 0o170000) !== 0o100000) return null;
  if (st.size > 1 << 20) throw fatal(`too large to be a .git file: '${shown}'`, "INVALID_ARGUMENT");
  const t = readText(ctx.fs, path) ?? "";
  if (!t.startsWith("gitdir: ")) throw fatal(`invalid gitfile format: ${shown}`, "INVALID_ARGUMENT");
  const target = t.slice(8).replace(/[\r\n]+$/, "");
  if (target === "") throw fatal(`no path in gitfile: ${shown}`, "INVALID_ARGUMENT");
  const abs = normalizeAbs(isAbs(target) ? target : `${dirname(path)}/${target}`);
  if (!isGitDir(ctx, abs)) throw fatal(`gitfile does not point to a valid repository: ${shown}`, "INVALID_ARGUMENT");
  return real(ctx, abs);
}

function real(ctx: Context, p: BStr): BStr {
  try {
    return ctx.fs.realpath(p);
  } catch {
    return p;
  }
}

/** Links on the way are followed, the last part need not exist. */
export function realPlace(ctx: Context, dir: BStr): BStr {
  if (dir === "") throw fatal("The empty string is not a valid path", "INVALID_ARGUMENT");
  const { fs } = ctx;
  try {
    const up = fs.realpath(dirname(dir));
    if (!isDirectory(fs, up)) throw fatal(`Invalid path '${dir}': Not a directory`, "FATAL");
    return `${up === "/" ? "" : up}/${basename(dir)}`;
  } catch (e) {
    if (e instanceof GitError) throw e;
    let gap = dirname(dir);
    while (!fs.stat(dirname(gap))) gap = dirname(gap);
    throw fatal(`Invalid path '${gap}': ${strerror(e)}`, "FATAL");
  }
}

/** Only the last part of the path to a work tree may be missing. */
function requireParents(ctx: Context, place: BStr, itself: boolean): void {
  if (itself ? ctx.fs.stat(place) : isDirectory(ctx.fs, dirname(place))) return;
  let gap = place;
  while (gap !== "/" && !ctx.fs.stat(dirname(gap))) gap = dirname(gap);
  throw fatal(`Invalid path '${gap}': ${isDirectory(ctx.fs, dirname(gap)) && !ctx.fs.stat(gap) ? "No such file or" : "Not a"} directory`, "NOT_FOUND");
}

function shownIn(ctx: Context, p: BStr): BStr {
  const base = ctx.cwd === "/" ? "/" : ctx.cwd + "/";
  return p.startsWith(base) ? p.slice(base.length) : p;
}

function commonDirOf(ctx: Context, gitDir: BStr): BStr {
  const env = ctx.env["GIT_COMMON_DIR"];
  if (env) return ctx.abs(env);
  const t = readText(ctx.fs, gitDir + "/commondir");
  if (t === null) return gitDir;
  const c = t.replace(/[\r\n]+$/, "");
  return real(ctx, normalizeAbs(isAbs(c) ? c : `${gitDir}/${c}`));
}

function prefixFor(workTree: BStr, cwd: BStr): BStr | null {
  if (!isInside(workTree, cwd)) return null;
  if (cwd === workTree) return "";
  return cwd.slice(workTree === "/" ? 1 : workTree.length + 1) + "/";
}

/** What a repository in the current directory would look like if there were one. */
export function absentLayout(ctx: Context): Layout {
  return { ...build(ctx, join(ctx.cwd, ".git"), ".git", { explicit: false, found: ctx.cwd, ignoreFormat: true }), absent: true };
}

function build(ctx: Context, gitDir: BStr, shown: BStr, how: { explicit: boolean; found: BStr | null } & SetupOptions): Layout {
  const commonDir = commonDirOf(ctx, gitDir);
  const f = readFormat(ctx, commonDir, gitDir, shownIn(ctx, commonDir + "/config"));
  if (f.problem && !how.ignoreFormat) throw fatal(f.problem, "UNSUPPORTED");
  applyStorageEnv(ctx, f);
  const envTree = ctx.env["GIT_WORK_TREE"];
  const muddled = envTree === undefined && f.bare === true && f.workTree !== null;
  let workTree: BStr | null;
  let configured = true;
  if (envTree === "") throw fatal("The empty string is not a valid path");
  // Said even when nothing has to be fetched.
  ctx.envBool("GIT_NO_LAZY_FETCH", false);
  const implicit = !ctx.envBool("GIT_IMPLICIT_WORK_TREE", true);
  // A linked work tree has files even when the main repository is bare.
  const bare = f.bare === true && gitDirIsMain(gitDir, commonDir, f);
  if (envTree !== undefined) {
    workTree = ctx.abs(envTree);
    requireParents(ctx, workTree, envTree.endsWith("/"));
    workTree = real(ctx, workTree);
  } else if (muddled) {
    ctx.warning("core.bare and core.worktree do not make sense");
    workTree = null;
  } else if (f.workTree !== null && gitDirIsMain(gitDir, commonDir, f)) {
    const path = isAbs(f.workTree) ? f.workTree : `${gitDir}/${f.workTree}`;
    if (how.enter && path !== f.workTree) enter(ctx, path, f.workTree);
    workTree = real(ctx, normalizeAbs(path));
  } else if (how.explicit) {
    workTree = bare || implicit ? null : ctx.cwd;
  } else if (how.found === null) {
    workTree = null;
  } else {
    configured = false;
    workTree = bare ? null : how.found;
  }
  const prefix = workTree === null ? null : prefixFor(workTree, ctx.cwd);
  // With a work tree of its own, or none, the name has to fit from where the user is.
  const above = how.found !== null && how.found !== ctx.cwd;
  if (!isAbs(shown) && (workTree === null ? above : configured && (prefix || above))) shown = real(ctx, gitDir);
  return {
    gitDir,
    commonDir,
    workTree,
    shownGitDir: shown,
    prefix,
    algo: f.algo,
    refFormat: f.refs.name,
    refPayload: f.refs.payload,
    objectPayload: f.objects.payload,
    bare: workTree === null && f.bare !== false ? true : bare && envTree === undefined,
    muddled,
    version: f.version,
    extensions: f.extensions,
    explicit: how.explicit,
  };
}

/** A relative work tree has to be there. */
function enter(ctx: Context, path: BStr, shown: BStr): void {
  const st = ctx.fs.stat(path);
  if (st && isDir(st.mode)) return;
  throw fatal(`cannot chdir to '${shown}': ${st ? "Not a directory" : "No such file or directory"}`);
}

/** The layout of a repository whose place is already known, whatever the environment says. */
export function openLayout(ctx: Context, gitDir: BStr, workTree: BStr | null): Layout {
  const commonDir = commonDirOf(ctx, gitDir);
  const f = readFormat(ctx, commonDir, gitDir, shownIn(ctx, commonDir + "/config"));
  if (f.problem) throw fatal(f.problem, "UNSUPPORTED");
  return {
    gitDir,
    commonDir,
    workTree,
    shownGitDir: gitDir,
    prefix: workTree === null ? null : prefixFor(workTree, ctx.cwd),
    algo: f.algo,
    refFormat: f.refs.name,
    refPayload: f.refs.payload,
    objectPayload: f.objects.payload,
    bare: workTree === null,
    muddled: false,
    version: f.version,
    extensions: f.extensions,
    explicit: true,
  };
}

function gitDirIsMain(gitDir: BStr, commonDir: BStr, f: RepositoryFormat): boolean {
  return gitDir === commonDir || hasWorktreeConfig(f);
}

/** Configuration that a repository itself must not be able to influence. */
export function protectedConfig(ctx: Context, includes = true): Config {
  const c = new Config();
  const inc = includes ? {} : null;
  loadSources(ctx, c, globalSources(ctx), inc, true);
  return c;
}

/** Read files that may be missing but must be readable otherwise, and what `git -c` says when `all` is set. */
export function loadSources(ctx: Context, c: Config, sources: readonly ConfigSource[], inc: IncludeContext | null, all = false): void {
  c.reread ??= (again) => loadSources(ctx, again, sources, inc, all);
  for (const s of sources) {
    try {
      c.loadFile(s, ctx, inc);
    } catch (e) {
      if (e instanceof GitError) throw e;
      ctx.warning(`unable to access '${s.shown}': ${strerror(e)}`);
      throw fatal("unknown error occurred while reading the configuration files", "CONFIG_INVALID");
    }
  }
  if (all) c.loadCommandLine(ctx.env, ctx, inc);
}

/** The files of the machine and of the user, in the order they are read. Relative names start at `base`, or where the user is. */
export function globalSources(ctx: Context, base: BStr | null = null, system = true): { scope: "system" | "global"; path: BStr; shown: BStr }[] {
  const out: { scope: "system" | "global"; path: BStr; shown: BStr }[] = [];
  const add = (scope: "system" | "global", p: BStr): void => void out.push({ scope, path: p === "" ? "" : base === null ? ctx.abs(p) : resolve(base, p), shown: p });
  if (system && !ctx.envBool("GIT_CONFIG_NOSYSTEM", false)) add("system", ctx.env["GIT_CONFIG_SYSTEM"] ?? "/etc/gitconfig");
  const g = ctx.env["GIT_CONFIG_GLOBAL"];
  if (g !== undefined) {
    if (g !== "") add("global", g);
    return out;
  }
  const home = ctx.home();
  const xdg = ctx.xdgConfig("config");
  if (xdg !== null) add("global", xdg);
  if (home !== null) add("global", `${home.replace(/\/$/, "")}/.gitconfig`);
  return out;
}

/** The one of the user's own files that is to be changed. */
export function userConfigFile(ctx: Context, base: BStr | null = null): { path: BStr; shown: BStr } {
  const list = globalSources(ctx, base, false);
  if (!list.length && ctx.env["GIT_CONFIG_GLOBAL"] === undefined) throw fatal("$HOME not set", "CONFIG_INVALID");
  const home = list[list.length - 1] ?? { path: ctx.cwd, shown: "" };
  const { path, shown } = ctx.fs.stat(home.path) ? home : (list.find((s) => s !== home && ctx.fs.access(s.path, 4)) ?? home);
  return { path, shown };
}

/** Refuse repositories of other users, unless safe.directory allows them. */
export function checkOwner(ctx: Context, gitDir: BStr, workTree: BStr | null, gitFile: BStr | null): void {
  const env = ctx.env;
  const faked = ctx.envBool("GIT_TEST_ASSUME_DIFFERENT_OWNER", false);
  if (!faked) {
    const uid = ctx.platform.uid();
    if (uid < 0 || ctx.platform.name !== "node") return;
    let me = uid;
    if (uid === 0 && env["SUDO_UID"] && /^\d+$/.test(env["SUDO_UID"]!)) me = Number(env["SUDO_UID"]);
    const mine = (p: BStr | null): boolean => {
      if (p === null) return true;
      const s = ctx.fs.lstat(p);
      return s === null || s.uid === me || s.uid === uid;
    };
    if (mine(gitFile) && mine(workTree) && mine(gitDir)) return;
  }
  const where = workTree ?? gitDir;
  if (pathTrusted(ctx, "safe.directory", where)) return;
  const q = /^[A-Za-z0-9+\-./:=@_^]+$/.test(where) ? where : `'${where.replace(/'/g, "'\\''")}'`;
  throw fatal(
    `detected dubious ownership in repository at '${where}'\nTo add an exception for this directory, call:\n\n\tgit config --global --add safe.directory ${q}`,
    "UNSAFE_REPOSITORY",
  );
}

/** Whether a list of paths in the protected configuration names `where`, a directory above it with `/*`, or `*`. */
export function pathTrusted(ctx: Context, key: BStr, where: BStr): boolean {
  let safe = false;
  for (const e of protectedConfig(ctx).all(key)) safe = safeDirectory(ctx, e, where, safe);
  return safe;
}

function safeDirectory(ctx: Context, e: ConfigEntry, where: BStr, before: boolean): boolean {
  if (e.value === null || e.value === "") return false;
  if (e.value === "*") return true;
  let v = e.value;
  v = expandUser(v, ctx);
  if (v === ".") v = ctx.cwd;
  if (!isAbs(v)) return before;
  if (v.endsWith("/*")) {
    const dir = real(ctx, v.slice(0, -2));
    return before || isInside(dir, real(ctx, where));
  }
  return before || real(ctx, normalizeAbs(v)) === real(ctx, where);
}

export interface SetupOptions {
  /** Return null instead of failing when there is no repository. */
  gently?: boolean;
  /** Accept repositories whose format we do not understand. */
  ignoreFormat?: boolean;
  /** Insist on being able to go to the work tree. */
  enter?: boolean;
}

/** Locate the repository for `ctx.cwd` and the environment. */
export function setup(ctx: Context, opts: SetupOptions = {}): Layout | null {
  if (!opts.gently) return locate(ctx, opts);
  try {
    return locate(ctx, opts);
  } catch (e) {
    // A repository that must not be used is as good as none.
    if (!(e instanceof GitError)) throw e;
    if (e.code === "NOT_A_REPOSITORY" || e.code === "UNSAFE_REPOSITORY") return null;
    if (e.code !== "UNSUPPORTED") throw e;
    ctx.warning(e.message);
    return null;
  }
}

function locate(ctx: Context, opts: SetupOptions): Layout | null {
  const envDir = ctx.env["GIT_DIR"];
  if (envDir !== undefined) {
    let dir = ctx.abs(envDir);
    if (envDir === "") throw fatal("not a git repository: ''", "NOT_A_REPOSITORY");
    const st = ctx.fs.stat(dir);
    let shown = envDir;
    if (st && (st.mode & 0o170000) === 0o100000) {
      const t = readGitFile(ctx, dir, envDir);
      if (t !== null) {
        dir = t;
        shown = t;
      }
    }
    if (!isGitDir(ctx, dir)) {
      throw fatal(`not a git repository: '${envDir}'`, "NOT_A_REPOSITORY");
    }
    const l = build(ctx, dir, shown, { explicit: true, found: null, ...opts });
    // Commands move to the top of the work tree, so a relative name no longer fits.
    if (l.workTree !== null && l.prefix !== null && l.prefix !== "" && !isAbs(l.shownGitDir)) l.shownGitDir = real(ctx, dir);
    return l;
  }

  const ceilings = ceilingDirs(ctx);
  const across = ctx.envBool("GIT_DISCOVERY_ACROSS_FILESYSTEM", false);
  const start = ctx.cwd;
  let device: number | null = null;
  let dir = start;
  for (;;) {
    const dot = join(dir, ".git");
    const st = ctx.fs.stat(dot);
    if (st) {
      const isFile = isReg(st.mode);
      if (!isFile && !isDir(st.mode)) throw fatal(`not a regular file: '${dot}'`, "INVALID_ARGUMENT");
      const target = isFile ? readGitFile(ctx, dot) : isDirectory(ctx.fs, dot) && isGitDir(ctx, dot) ? dot : null;
      if (target !== null) {
        checkOwner(ctx, target, dir, isFile ? dot : null);
        return build(ctx, target, isFile ? target : ".git", { explicit: false, found: dir, ...opts });
      }
    }
    if (isGitDir(ctx, dir)) {
      checkBareAllowed(ctx, dir);
      checkOwner(ctx, dir, null, null);
      return build(ctx, dir, dir === start ? "." : dir, { explicit: false, found: null, ...opts });
    }
    const up = dirname(dir);
    if (up === dir || ceilings.has(up)) {
      throw fatal("not a git repository (or any of the parent directories): .git", "NOT_A_REPOSITORY");
    }
    if (!across) {
      device ??= ctx.fs.stat(dir)?.dev ?? null;
      const next = ctx.fs.stat(up)?.dev ?? null;
      if (device !== null && next !== null && next !== device) {
          throw fatal(
          `not a git repository (or any parent up to mount point ${dir})\nStopping at filesystem boundary (GIT_DISCOVERY_ACROSS_FILESYSTEM not set).`,
          "NOT_A_REPOSITORY",
        );
      }
    }
    dir = up;
  }
}

function checkBareAllowed(ctx: Context, dir: BStr): void {
  ctx.trace.data("setup", "implicit-bare-repository", dir, false);
  const v = protectedConfig(ctx).get("safe.barerepository");
  if (v !== "explicit") return;
  // A git directory that belongs to a work tree is not an embedded bare repository.
  if (basename(dir) === ".git" || /\/\.git\/(worktrees|modules)\//.test(dir)) return;
  throw fatal(`cannot use bare repository '${dir}' (safe.bareRepository is 'explicit')`, "NOT_A_REPOSITORY");
}

function ceilingDirs(ctx: Context): Set<BStr> {
  const out = new Set<BStr>();
  const v = ctx.env["GIT_CEILING_DIRECTORIES"];
  if (!v) return out;
  let resolveLinks = true;
  for (const p of v.split(":")) {
    if (p === "") {
      resolveLinks = false;
      continue;
    }
    if (!isAbs(p)) continue;
    const n = normalizeAbs(p);
    out.add(resolveLinks ? real(ctx, n) : n);
  }
  return out;
}
