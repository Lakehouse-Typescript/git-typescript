import { ConfigFile } from "./config/edit.js";
import { Config, parseConfig } from "./config/config.js";
import type { Context } from "./context.js";
import { newFormat, parseObjectStorage, parseRefStorage, readFormat, storageText, type RefFormat, type RepositoryFormat, type StorageUri } from "./format.js";
import { hashAlgo, SHA1, type HashAlgo } from "./objects/hash.js";
import { isDir, isLnk, isReg, S_IFMT } from "./platform/types.js";
import { isValidRefName } from "./refs/names.js";
import { REFTABLE_STUB, writeRefStubs } from "./refs/stubs.js";
import { adjustMode, Repository, parseSharedMode } from "./repository.js";
import { isGitDir, openLayout, protectedConfig } from "./setup.js";
import type { BStr } from "./util/bytes.js";
import { adviceOn } from "./util/advice.js";
import { fatal, GitError, isMissing, strerror } from "./util/errors.js";
import { exists, mkdirs, readDirOrEmpty, readText, writeText } from "./util/fsutil.js";
import { basename, isAbs, normalizeAbs, relative } from "./util/paths.js";

/** Creating repositories, and bringing existing ones up to date with templates and settings. */

export interface InitOptions {
  /** Absolute. The name is the one the caller wants to see, even when it is a link or a ".git" file. */
  gitDir: BStr;
  /** Absolute; null for a bare repository. */
  workTree: BStr | null;
  /** Keep the repository here and leave a ".git" file at `gitDir`. Absolute. */
  separateDir?: BStr | null;
  /** Directory with files for new repositories; "" for none. */
  template?: BStr | null;
  /** Used when neither the caller nor the environment nor the configuration names a template directory. */
  defaultTemplate?: BStr | null;
  /** Record core.worktree because the work tree is not next to the git directory. */
  recordWorkTree?: boolean;
  algo?: HashAlgo | null;
  refs?: StorageUri<RefFormat> | null;
  objects?: StorageUri<"files"> | null;
  /** Name of the first branch, without refs/heads/. */
  branch?: BStr | null;
  /** Full name for HEAD to point at; wins over `branch`. */
  headRef?: BStr | null;
  /** core.sharedRepository as typed: null takes it from the configuration. */
  shared?: BStr | null;
  /** No warnings or advice. */
  quiet?: boolean;
  /** Leave refs and HEAD for finishRepository(), because the format is still open. */
  unfinished?: boolean;
}

export interface InitResult {
  repo: Repository;
  /** The repository was there before. */
  existed: boolean;
  /** Several users share it, by its own configuration or by this call. */
  shared: boolean;
}

/** Name for the first branch of a new repository. */
export function defaultBranch(ctx: Context, config: Config, quiet = false): BStr {
  let from = "init.defaultBranch";
  let name = ctx.env["GIT_TEST_DEFAULT_INITIAL_BRANCH_NAME"] || null;
  if (name !== null) from = "GIT_TEST_DEFAULT_INITIAL_BRANCH_NAME";
  else name = config.get("init.defaultbranch");
  if (name === null) {
    name = "master";
    if (!quiet && adviceOn(ctx, config, "defaultBranchName")) {
      const off = config.has("advice.defaultbranchname") ? "" : '\n\nDisable this message with "git config set --global advice.defaultBranchName false"';
      ctx.hint(
        `Using '${name}' as the name for the initial branch. This default branch name\n` +
          'will change to "main" in Git 3.0. To configure the initial branch name\n' +
          "to use in all of your new repositories, which will suppress this warning,\n" +
          "call:\n\n\tgit config --global init.defaultBranch <name>\n\n" +
          "Names commonly chosen instead of 'master' are 'main', 'trunk' and\n" +
          "'development'. The just-created branch can be renamed via this command:\n\n" +
          `\tgit branch -m <name>${off}`,
      );
    }
  }
  if (!isValidRefName(`refs/heads/${name}`)) throw fatal(`invalid branch name: ${from} = ${name}`, "REF_INVALID");
  return name;
}

interface Storage {
  algo: HashAlgo;
  refs: StorageUri<RefFormat>;
  objects: StorageUri<"files">;
  /** Asked for by name rather than taken from a default. */
  explicit: { algo: boolean; refs: boolean; objects: boolean };
}

/** Formats for a new repository: options first, then the environment, then the configuration. */
function chooseStorage(ctx: Context, config: Config, o: InitOptions, settled: boolean): Storage {
  const { env } = ctx;
  const plain = newFormat();
  const out: Storage = { algo: SHA1, refs: plain.refs, objects: plain.objects, explicit: { algo: false, refs: false, objects: false } };
  const fromConfig = <T>(keys: string[], what: string, parse: (v: BStr) => T | null): T | null => {
    let first: T | null = null;
    for (const k of keys) {
      const v = config.get(k);
      if (v === null) continue;
      const got = parse(v);
      if (!got) ctx.warning(`unknown ${what} '${v}'`);
      first ??= got;
    }
    return first;
  };
  const fromEnv = <T>(names: string[], what: string, parse: (v: BStr) => T | null): T | null => {
    const name = names.find((n) => env[n] !== undefined);
    if (name === undefined) return null;
    const got = parse(env[name]!);
    if (!got) throw fatal(`unknown ${what} format specified via ${name}: '${env[name]}'`, "INVALID_ARGUMENT");
    return got;
  };

  const hashConfig = fromConfig(["init.defaultobjectformat"], "hash algorithm", hashAlgo);
  const refConfig = fromConfig(["init.defaultrefstorageformat", "init.defaultrefformat"], "ref storage format", parseRefStorage);
  const objectConfig = fromConfig(["init.defaultobjectstorageformat"], "object storage format", parseObjectStorage);

  if (o.algo) {
    out.algo = o.algo;
    out.explicit.algo = true;
  } else if (!settled && env["GIT_DEFAULT_HASH"] !== undefined) {
    const a = hashAlgo(env["GIT_DEFAULT_HASH"]);
    if (!a) throw fatal(`unknown hash algorithm '${env["GIT_DEFAULT_HASH"]}'`, "INVALID_ARGUMENT");
    out.algo = a;
  } else if (hashConfig) out.algo = hashConfig;

  const refsNow = o.refs ?? fromEnv(["GIT_REF_STORAGE_FORMAT", "GIT_REFERENCE_BACKEND"], "ref storage", parseRefStorage);
  if (refsNow) {
    out.refs = refsNow;
    out.explicit.refs = true;
  } else if (!settled) {
    const d = fromEnv(["GIT_DEFAULT_REF_STORAGE_FORMAT", "GIT_DEFAULT_REF_FORMAT"], "ref storage", parseRefStorage) ?? refConfig;
    if (d) out.refs = d;
    else if (config.bool("feature.experimental", false)) out.refs = { name: "reftable", payload: null };
  }

  const objectsNow = o.objects ?? fromEnv(["GIT_OBJECT_STORAGE_FORMAT"], "object storage", parseObjectStorage);
  if (objectsNow) {
    out.objects = objectsNow;
    out.explicit.objects = true;
  } else if (!settled) {
    out.objects = fromEnv(["GIT_DEFAULT_OBJECT_STORAGE_FORMAT"], "object storage", parseObjectStorage) ?? objectConfig ?? out.objects;
  }
  return out;
}

export function initRepository(ctx: Context, o: InitOptions): InitResult {
  const { fs } = ctx;
  const gitDir = o.separateDir ? moveGitDir(ctx, o.gitDir, o.separateDir) : followGitFile(ctx, o.gitDir);
  const commonDir = commonOf(ctx, gitDir);
  const outer = protectedConfig(ctx);
  const old = readFormat(ctx, commonDir, gitDir, `${commonDir}/config`);
  if (old.problem) throw fatal(old.problem, "UNSUPPORTED");
  const want = chooseStorage(ctx, outer, o, old.settled);
  if (old.settled) {
    refuseOtherFormat(want, old);
    want.algo = old.algo;
    want.refs = old.refs;
    want.objects = old.objects;
  }
  const place = fs.stat(gitDir);
  if (!place) mkdirOrDie(ctx, gitDir);
  else if (!isDir(place.mode)) throw fatal(`invalid gitfile format: ${gitDir}`, "NOT_A_REPOSITORY");
  const asked = o.shared === undefined || o.shared === null ? null : parseSharedMode(o.shared);
  copyTemplates(ctx, o, outer, commonDir, asked ?? sharedIn(readText(fs, `${commonDir}/config`)) ?? sharedIn(null, outer) ?? 0);

  const existed = headExists(ctx, gitDir);
  const configPath = commonDir + "/config";
  const hadConfig = exists(fs, configPath);
  writeSettings(ctx, o, want, commonDir);
  const repo = new Repository(ctx, openLayout(ctx, gitDir, o.workTree));
  const shows = repo.sharedMode !== 0;
  const shared = asked ?? repo.sharedMode;
  repo.sharedMode = shared;
  if (shared !== 0) {
    const file = new ConfigFile(ctx, configPath);
    file.set("core.sharedrepository", shared < 0 ? `0${(-shared).toString(8)}` : shared === 0o660 ? "1" : "2");
    file.set("receive.denyNonFastforwards", "true");
    repo.reloadConfig();
    repo.sharedMode = shared;
    for (const p of [gitDir, commonDir]) repo.adjustShared(p, true);
    if (!hadConfig) repo.adjustShared(configPath, false);
  }

  if (o.unfinished) {
    if (!exists(fs, `${gitDir}/refs`)) fs.mkdir(`${gitDir}/refs`);
    writeText(fs, `${gitDir}/HEAD`, "ref: refs/heads/.invalid\n");
  } else createRefs(repo, o, outer, existed);
  for (const d of ["", "/pack", "/info"]) {
    const p = repo.objectDir + d;
    if (exists(fs, p)) continue;
    mkdirs(fs, p, (made) => repo.adjustShared(made, true));
  }
  if (repo.layout.objectPayload !== null && ctx.env["GIT_OBJECT_DIRECTORY"] === undefined) {
    const p = `${commonDir}/objects`;
    if (!exists(fs, p)) {
      fs.mkdir(p);
      repo.adjustShared(p, true);
    }
  }
  return { repo, existed, shared: shows || shared !== 0 };
}

/** Settle on a hash and get ready for refs. HEAD still has to be set. */
export function finishRepository(repo: Repository, algo: HashAlgo): Repository {
  const { ctx, gitDir, workTree } = repo;
  let settled = repo;
  if (algo !== repo.algo) {
    repo.configFile.set("extensions.objectformat", algo.name);
    repo.configFile.set("core.repositoryformatversion", "1");
    settled = new Repository(ctx, openLayout(ctx, gitDir, workTree));
    settled.sharedMode = repo.sharedMode;
  }
  prepareRefs(settled);
  return settled;
}

function refuseOtherFormat(want: Storage, now: RepositoryFormat): void {
  const refuse = (what: string): never => {
    throw fatal(`attempt to reinitialize repository with different ${what}`, "INVALID_ARGUMENT");
  };
  if (want.explicit.algo && want.algo !== now.algo) refuse("hash");
  if (want.explicit.refs && want.refs.name !== now.refs.name) refuse("reference storage format");
  if (want.explicit.refs && want.refs.payload !== now.refs.payload) refuse("reference storage payload");
  if (want.explicit.objects && want.objects.payload !== now.objects.payload) refuse("object storage payload");
}

function sharedIn(text: BStr | null, c = new Config()): number | null {
  if (text !== null) for (const e of parseConfig(text)) c.add({ ...e, scope: "local", origin: "file", file: "" });
  const e = c.entry("core.sharedrepository");
  return e ? parseSharedMode(e.value) : null;
}

function commonOf(ctx: Context, gitDir: BStr): BStr {
  const t = readText(ctx.fs, gitDir + "/commondir");
  if (t === null) return gitDir;
  const c = t.replace(/[\r\n]+$/, "");
  return normalizeAbs(isAbs(c) ? c : `${gitDir}/${c}`);
}

function mkdirOrDie(ctx: Context, dir: BStr): void {
  try {
    ctx.fs.mkdir(dir);
  } catch (e) {
    throw fatal(`cannot mkdir ${dir}: ${strerror(e)}`, "FATAL");
  }
}

function headExists(ctx: Context, gitDir: BStr): boolean {
  const st = ctx.fs.lstat(gitDir + "/HEAD");
  if (!st) return false;
  return isLnk(st.mode) || ctx.fs.access(gitDir + "/HEAD", 4);
}

/** Where a ".git" file points, or the directory itself. */
function followGitFile(ctx: Context, dir: BStr): BStr {
  const st = ctx.fs.stat(dir);
  if (!st || !isReg(st.mode)) return st ? ctx.fs.realpath(dir) : dir;
  const t = readText(ctx.fs, dir) ?? "";
  if (!t.startsWith("gitdir: ")) throw fatal(`invalid gitfile format: ${dir}`, "NOT_A_REPOSITORY");
  const target = t.slice(8).replace(/[\r\n]+$/, "");
  const abs = normalizeAbs(isAbs(target) ? target : `${dir.slice(0, dir.lastIndexOf("/"))}/${target}`);
  if (!isGitDir(ctx, abs)) throw fatal(`gitfile does not point to a valid repository: ${dir}`, "NOT_A_REPOSITORY");
  return ctx.fs.realpath(abs);
}

/** Put (or keep) the repository in `to` and leave a pointer at `link`. */
function moveGitDir(ctx: Context, link: BStr, to: BStr): BStr {
  const { fs } = ctx;
  const st = fs.lstat(link);
  if (st) {
    let from = followGitFile(ctx, link);
    // Moving a linked worktree's repository means moving the main one.
    const main = commonOf(ctx, from);
    const viaWorktree = main !== from;
    if (viaWorktree) from = main;
    if (viaWorktree && readFormat(ctx, main, main, `${main}/config`).bare) throw fatal("--separate-git-dir incompatible with bare repository", "INVALID_ARGUMENT");
    const there = fs.stat(to) ? fs.realpath(to) : to;
    if (from !== there) {
      try {
        fs.rename(from, to);
      } catch (e) {
        throw fatal(`unable to move ${from} to ${to}: ${strerror(e)}`, "FATAL");
      }
      repairWorktrees(ctx, from, to);
    }
    if (viaWorktree) {
      if (basename(from) === ".git" && !exists(fs, from)) writeText(fs, from, `gitdir: ${to}\n`);
      return to;
    }
    const kind = st.mode & S_IFMT;
    if (isLnk(kind)) writeText(fs, from, `gitdir: ${to}\n`);
    else writeText(fs, link, `gitdir: ${to}\n`);
    return to;
  }
  writeText(fs, link, `gitdir: ${to}\n`);
  return to;
}

/** Linked work trees point at the repository by path; follow it to its new home. */
function repairWorktrees(ctx: Context, from: BStr, to: BStr): void {
  const { fs } = ctx;
  for (const e of readDirOrEmpty(fs, `${to}/worktrees`)) {
    const file = `${to}/worktrees/${e.name}/gitdir`;
    const t = readText(fs, file)?.replace(/[\r\n]+$/, "");
    if (!t) continue;
    const isRelative = !isAbs(t);
    const dotGit = isRelative ? normalizeAbs(`${from}/worktrees/${e.name}/${t}`) : t;
    const st = fs.lstat(dotGit);
    if (!st || !isReg(st.mode)) continue;
    const back = `${to}/worktrees/${e.name}`;
    if (isRelative) {
      writeText(fs, file, `${relative(back, dotGit)}\n`);
      writeText(fs, dotGit, `gitdir: ${relative(dotGit.slice(0, dotGit.lastIndexOf("/")), back)}\n`);
    } else writeText(fs, dotGit, `gitdir: ${back}\n`);
  }
}

// ---- templates

function copyTemplates(ctx: Context, o: InitOptions, config: Config, to: BStr, shared: number): void {
  const chosen = o.template ?? ctx.env["GIT_TEMPLATE_DIR"] ?? config.path("init.templatedir", ctx) ?? o.defaultTemplate ?? "";
  if (chosen === "") return;
  const from = ctx.abs(chosen);
  if (!there(ctx, from)) {
    ctx.warning(`templates not found in ${chosen}`);
    return;
  }
  const f = readFormat(ctx, from, from, `${from}/config`);
  if (f.problem) {
    ctx.warning(`not copying templates from '${chosen}': ${f.problem}`);
    return;
  }
  copyDir(ctx, from, to, shared);
}

function there(ctx: Context, path: BStr): boolean {
  try {
    return ctx.fs.stat(path) !== null;
  } catch {
    // too long, or out of reach
    return false;
  }
}

function copyDir(ctx: Context, from: BStr, to: BStr, shared: number): void {
  const { fs } = ctx;
  for (const e of fs.readdir(from)) {
    if (e.name.startsWith(".")) continue;
    const src = `${from}/${e.name}`;
    const dst = `${to}/${e.name}`;
    const have = fs.lstat(dst);
    const st = fs.lstat(src)!;
    if (isDir(st.mode)) {
      if (!have) {
        fs.mkdir(dst);
        adjustMode(ctx, dst, true, shared);
      }
      copyDir(ctx, src, dst, shared);
    } else if (have) continue;
    else if (isLnk(st.mode)) fs.symlink(fs.readlink(src), dst);
    else if (isReg(st.mode)) {
      fs.writeFile(dst, fs.readFile(src), { mode: st.mode & 0o100 ? 0o777 : 0o666 });
      adjustMode(ctx, dst, false, shared);
    } else ctx.error(`ignoring template ${src}`);
  }
}

// ---- settings

function writeSettings(ctx: Context, o: InitOptions, s: Storage, commonDir: BStr): void {
  const path = commonDir + "/config";
  const file = new ConfigFile(ctx, path);
  const outer = protectedConfig(ctx);
  const sub = outer.bool("init.defaultsubmodulepathconfig", false);
  const refs = storageText(s.refs);
  const objects = storageText(s.objects);
  const old = readFormat(ctx, commonDir, commonDir, path);
  const has = (x: string): boolean => old.extensions.has(x);

  const extension = (name: string, value: BStr | null): boolean => {
    if (value !== null) file.set(`extensions.${name}`, value);
    else if (has(name)) file.unset(`extensions.${name}`);
    return value !== null;
  };
  let v1 = extension("objectformat", s.algo === SHA1 ? null : s.algo.name);
  v1 = extension("refstorage", refs === "files" ? null : refs) || v1;
  v1 = extension("objectstorage", objects === "files" ? null : objects) || v1;
  if (sub) v1 = extension("submodulepathconfig", "true") || v1;
  v1 ||= has("submodulepathconfig") || has("relativeworktrees") || has("noop-v1");
  file.set("core.repositoryformatversion", v1 ? "1" : "0");

  file.set("core.filemode", String(modesWork(ctx, path)));
  file.set("core.bare", String(o.workTree === null));
  if (o.workTree !== null) {
    const seen = new Repository(ctx, openLayout(ctx, commonDir, o.workTree)).config;
    if (!seen.has("core.logallrefupdates")) file.set("core.logallrefupdates", "true");
    if (o.recordWorkTree) file.set("core.worktree", o.workTree);
  }
}

/** Whether the file system keeps the executable bit. */
function modesWork(ctx: Context, path: BStr): boolean {
  const { fs } = ctx;
  const st = fs.lstat(path);
  if (!st) return true;
  try {
    fs.chmod(path, (st.mode & 0o7777) ^ 0o100);
    const after = fs.lstat(path)!;
    fs.chmod(path, st.mode & 0o7777);
    return (after.mode & 0o7777) !== (st.mode & 0o7777);
  } catch {
    return false;
  }
}

// ---- refs

function prepareRefs(repo: Repository): void {
  const { ctx, gitDir, commonDir, layout } = repo;
  if (layout.refFormat !== "files" || layout.refPayload !== null) {
    const why = layout.refPayload !== null ? "repository uses alternate refs storage" : REFTABLE_STUB;
    writeRefStubs(ctx, gitDir, commonDir, why, (p, d) => repo.adjustShared(p, d));
  }
  repo.refs.backend.init();
}

function createRefs(repo: Repository, o: InitOptions, config: Config, existed: boolean): void {
  const { ctx } = repo;
  prepareRefs(repo);
  if (existed) {
    if (o.branch !== undefined && o.branch !== null) ctx.warning(`re-init: ignored --initial-branch=${o.branch}`);
    return;
  }
  const branch = o.headRef ?? `refs/heads/${o.branch ?? defaultBranch(ctx, config, o.quiet)}`;
  if (!isValidRefName(branch)) throw fatal(`invalid initial branch name: '${o.branch}'`, "REF_INVALID");
  try {
    repo.refs.transaction().symref("HEAD", branch, undefined, { skipLog: true }).commit({ initial: true });
  } catch (e) {
    if (e instanceof GitError || isMissing(e)) throw fatal(`could not set HEAD: ${(e as Error).message}`, "FATAL");
    throw e;
  }
}
