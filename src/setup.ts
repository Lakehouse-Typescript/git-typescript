import type { ConfigEntry } from "./config/config.js";
import { Config, ConfigSyntaxError, parseBool, parseConfig } from "./config/config.js";
import type { Context } from "./context.js";
import { hashAlgo, SHA1, type HashAlgo } from "./objects/hash.js";
import type { BStr } from "./util/bytes.js";
import { fatal, GitError } from "./util/errors.js";
import { isDirectory, readText } from "./util/fsutil.js";
import { basename, dirname, isAbs, isInside, join, normalizeAbs } from "./util/paths.js";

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
  refFormat: "files" | "reftable";
  refPayload: BStr | null;
  bare: boolean;
  version: number;
  extensions: Map<BStr, BStr | null>;
  /** Found through GIT_DIR rather than by walking up. */
  explicit: boolean;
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
    if (t !== null) common = normalizeAbs(isAbs(t.trim()) ? t.trim() : `${dir}/${t.trim()}`);
  }
  const objects = env["GIT_OBJECT_DIRECTORY"];
  if (objects ? !fs.access(ctx.abs(objects), 1) : !fs.access(common + "/objects", 1)) return false;
  return fs.access(common + "/refs", 1);
}

/** Target of a ".git" file. `null` when it is not one. */
export function readGitFile(ctx: Context, path: BStr): BStr | null {
  const st = ctx.fs.stat(path);
  if (!st || (st.mode & 0o170000) !== 0o100000) return null;
  if (st.size > 1 << 20) throw fatal(`too large to be a .git file: '${path}'`, "NOT_A_REPOSITORY");
  const t = readText(ctx.fs, path) ?? "";
  if (!t.startsWith("gitdir: ")) throw fatal(`invalid gitfile format: ${path}`, "NOT_A_REPOSITORY");
  const target = t.slice(8).replace(/[\r\n]+$/, "");
  if (target === "") throw fatal(`no path in gitfile: ${path}`, "NOT_A_REPOSITORY");
  const abs = normalizeAbs(isAbs(target) ? target : `${dirname(path)}/${target}`);
  if (!isGitDir(ctx, abs)) throw fatal(`not a git repository: ${isAbs(target) ? target : abs}`, "NOT_A_REPOSITORY");
  return real(ctx, abs);
}

function real(ctx: Context, p: BStr): BStr {
  try {
    return ctx.fs.realpath(p);
  } catch {
    return p;
  }
}

const KNOWN_ANY = new Set(["noop", "preciousobjects", "partialclone", "worktreeconfig"]);
const KNOWN_V1 = new Set(["noop-v1", "objectformat", "compatobjectformat", "refstorage", "relativeworktrees", "submodulepathconfig", "objectstorage"]);

interface Format {
  version: number;
  extensions: Map<BStr, BStr | null>;
  bare: boolean | null;
  workTree: BStr | null;
  algo: HashAlgo;
  refFormat: "files" | "reftable";
  refPayload: BStr | null;
  problem: string | null;
}

function readFormat(ctx: Context, commonDir: BStr, gitDir: BStr): Format {
  const f: Format = { version: 0, extensions: new Map(), bare: null, workTree: null, algo: SHA1, refFormat: "files", refPayload: null, problem: null };
  const text = readText(ctx.fs, commonDir + "/config");
  if (text === null) return f;
  let raw;
  try {
    raw = parseConfig(text);
  } catch (e) {
    if (e instanceof ConfigSyntaxError) throw fatal(`bad config line ${e.line} in file ${shownIn(ctx, commonDir)}/config`, "CONFIG_INVALID");
    throw e;
  }
  const load = (list: typeof raw, worktreeFile: boolean): void => {
    for (const e of list) {
      if (e.key === "core.bare") f.bare = parseBool(e.value);
      else if (e.key === "core.worktree") f.workTree = e.value;
      else if (worktreeFile) continue;
      else if (e.key === "core.repositoryformatversion") f.version = Number(e.value);
      else if (e.key.startsWith("extensions.")) f.extensions.set(e.key.slice(11), e.value);
    }
  };
  load(raw, false);
  const unknown: BStr[] = [];
  const v1only: BStr[] = [];
  for (const [k, v] of f.extensions) {
    if (KNOWN_ANY.has(k)) continue;
    if (KNOWN_V1.has(k)) {
      v1only.push(k);
      if (k === "objectformat") {
        const a = v === null ? null : hashAlgo(v);
        if (!a) throw new GitError("CONFIG_INVALID", `invalid value for 'extensions.objectformat': '${v}'`);
        if (f.version >= 1) f.algo = a;
      } else if (k === "refstorage") {
        const m = /^([^:]*)(?::\/\/(.*))?$/.exec(v ?? "");
        const name = m?.[1];
        if (name !== "files" && name !== "reftable") throw new GitError("CONFIG_INVALID", `invalid value for 'extensions.refstorage': '${v}'`);
        if (f.version >= 1) {
          f.refFormat = name;
          f.refPayload = m?.[2] ?? null;
        }
      }
    } else {
      unknown.push(k);
    }
  }
  if (f.version > 1) {
    f.problem = `Expected git repo version <= 1, found ${f.version}`;
  } else if (f.version >= 1 && unknown.length) {
    f.problem = `unknown repository extension${unknown.length > 1 ? "s" : ""} found:${unknown.map((u) => `\n\t${u}`).join("")}`;
  } else if (f.version === 0 && v1only.length) {
    f.problem = `repo version is 0, but v1-only extension${v1only.length > 1 ? "s" : ""} found:${v1only.map((u) => `\n\t${u}`).join("")}`;
  }
  if (parseBool(f.extensions.get("worktreeconfig") ?? "false")) {
    const t = readText(ctx.fs, gitDir + "/config.worktree");
    if (t !== null) load(parseConfig(t), true);
  }
  return f;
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

function build(ctx: Context, gitDir: BStr, shown: BStr, how: { explicit: boolean; found: BStr | null; ignoreFormat?: boolean }): Layout {
  const commonDir = commonDirOf(ctx, gitDir);
  const f = readFormat(ctx, commonDir, gitDir);
  if (f.problem && !how.ignoreFormat) throw fatal(f.problem, "UNSUPPORTED");
  const envTree = ctx.env["GIT_WORK_TREE"];
  let workTree: BStr | null;
  const implicit = !ctx.envBool("GIT_IMPLICIT_WORK_TREE", true);
  if (envTree !== undefined) {
    workTree = real(ctx, ctx.abs(envTree));
  } else if (f.workTree !== null && (how.explicit || gitDir === commonDir || true) && gitDirIsMain(gitDir, commonDir, f)) {
    if (f.bare) ctx.warning("core.bare and core.worktree do not make sense");
    workTree = real(ctx, normalizeAbs(isAbs(f.workTree) ? f.workTree : `${gitDir}/${f.workTree}`));
  } else if (how.explicit) {
    workTree = f.bare || implicit ? null : ctx.cwd;
  } else if (how.found === null) {
    workTree = null;
  } else {
    // A linked worktree has files even when the main repository is bare.
    workTree = f.bare && gitDir === commonDir ? null : how.found;
  }
  if (f.bare && f.workTree !== null && envTree === undefined) workTree = null;
  return {
    gitDir,
    commonDir,
    workTree,
    shownGitDir: shown,
    prefix: workTree === null ? null : prefixFor(workTree, ctx.cwd),
    algo: f.algo,
    refFormat: f.refFormat,
    refPayload: f.refPayload,
    bare: workTree === null && f.bare !== false ? true : f.bare === true && envTree === undefined && gitDir === commonDir,
    version: f.version,
    extensions: f.extensions,
    explicit: how.explicit,
  };
}

function gitDirIsMain(gitDir: BStr, commonDir: BStr, f: Format): boolean {
  return gitDir === commonDir || parseBool(f.extensions.get("worktreeconfig") ?? "false") === true;
}

/** Configuration that a repository itself must not be able to influence. */
export function protectedConfig(ctx: Context): Config {
  const c = new Config();
  for (const s of globalSources(ctx)) c.loadFile(s, ctx, {});
  c.loadCommandLine(ctx.env);
  return c;
}

export function globalSources(ctx: Context): { scope: "system" | "global"; path: BStr; shown: BStr }[] {
  const out: { scope: "system" | "global"; path: BStr; shown: BStr }[] = [];
  const add = (scope: "system" | "global", p: BStr): void => void out.push({ scope, path: ctx.abs(p), shown: p });
  if (!ctx.envBool("GIT_CONFIG_NOSYSTEM", false)) add("system", ctx.env["GIT_CONFIG_SYSTEM"] ?? "/etc/gitconfig");
  const g = ctx.env["GIT_CONFIG_GLOBAL"];
  if (g !== undefined) {
    if (g !== "") add("global", g);
    return out;
  }
  const home = ctx.home();
  const xdg = ctx.env["XDG_CONFIG_HOME"];
  if (xdg) add("global", `${xdg}/git/config`);
  else if (home) add("global", `${home}/.config/git/config`);
  if (home) add("global", `${home}/.gitconfig`);
  return out;
}

function checkOwner(ctx: Context, gitDir: BStr, workTree: BStr | null, gitFile: BStr | null): void {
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
  let safe = false;
  for (const e of protectedConfig(ctx).all("safe.directory")) safe = safeDirectory(ctx, e, where, safe);
  if (safe) return;
  const q = /^[A-Za-z0-9+\-./:=@_^]+$/.test(where) ? where : `'${where.replace(/'/g, "'\\''")}'`;
  throw fatal(
    `detected dubious ownership in repository at '${where}'\nTo add an exception for this directory, call:\n\n\tgit config --global --add safe.directory ${q}`,
    "NOT_A_REPOSITORY",
  );
}

function safeDirectory(ctx: Context, e: ConfigEntry, where: BStr, before: boolean): boolean {
  if (e.value === null || e.value === "") return false;
  if (e.value === "*") return true;
  let v = e.value;
  if (v.startsWith("~")) v = (ctx.home() ?? "") + v.slice(1);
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
}

/** Locate the repository for `ctx.cwd` and the environment. */
export function setup(ctx: Context, opts: SetupOptions = {}): Layout | null {
  const envDir = ctx.env["GIT_DIR"];
  if (envDir !== undefined) {
    let dir = ctx.abs(envDir);
    if (envDir === "") throw fatal("not a git repository: ''", "NOT_A_REPOSITORY");
    const st = ctx.fs.stat(dir);
    let shown = envDir;
    if (st && (st.mode & 0o170000) === 0o100000) {
      const t = readGitFile(ctx, dir);
      if (t !== null) {
        dir = t;
        shown = t;
      }
    }
    if (!isGitDir(ctx, dir)) {
      if (opts.gently) return null;
      throw fatal(`not a git repository: '${envDir}'`, "NOT_A_REPOSITORY");
    }
    const l = build(ctx, dir, shown, { explicit: true, found: null, ignoreFormat: opts.ignoreFormat });
    // Commands move to the top of the work tree, so a relative name no longer fits.
    if (l.workTree !== null && l.prefix !== null && l.prefix !== "" && !isAbs(l.shownGitDir)) l.shownGitDir = real(ctx, dir);
    return l;
  }

  const ceilings = ceilingDirs(ctx);
  const start = ctx.cwd;
  let device: number | null = null;
  let dir = start;
  for (;;) {
    const dot = join(dir, ".git");
    const st = ctx.fs.stat(dot);
    if (st) {
      const isFile = (st.mode & 0o170000) === 0o100000;
      const target = isFile ? readGitFile(ctx, dot) : isDirectory(ctx.fs, dot) && isGitDir(ctx, dot) ? dot : null;
      if (target !== null) {
        checkOwner(ctx, target, dir, isFile ? dot : null);
        return build(ctx, target, isFile ? target : ".git", { explicit: false, found: dir, ignoreFormat: opts.ignoreFormat });
      }
    }
    if (isGitDir(ctx, dir)) {
      checkBareAllowed(ctx, dir);
      checkOwner(ctx, dir, null, null);
      return build(ctx, dir, dir === start ? "." : dir, { explicit: false, found: null, ignoreFormat: opts.ignoreFormat });
    }
    const up = dirname(dir);
    if (up === dir || ceilings.has(up)) {
      if (opts.gently) return null;
      throw fatal("not a git repository (or any of the parent directories): .git", "NOT_A_REPOSITORY");
    }
    if (!ctx.envBool("GIT_DISCOVERY_ACROSS_FILESYSTEM", false)) {
      device ??= ctx.fs.stat(dir)?.dev ?? null;
      const next = ctx.fs.stat(up)?.dev ?? null;
      if (device !== null && next !== null && next !== device) {
        if (opts.gently) return null;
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
