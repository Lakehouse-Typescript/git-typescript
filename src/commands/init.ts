import type { Invocation } from "../cli/command.js";
import { defaultTemplateDir } from "../cli/install.js";
import { Options } from "../cli/options.js";
import { parseObjectStorage, parseRefStorage, type StorageUri, type RefFormat } from "../format.js";
import { checkSettings, checkStorageSettings } from "../config/check.js";
import { protectedConfig } from "../setup.js";
import { initRepository } from "../init.js";
import { hashAlgo, type HashAlgo } from "../objects/hash.js";
import { isDir } from "../platform/types.js";
import { parseSharedMode } from "../repository.js";
import { realPlace } from "../setup.js";
import type { BStr } from "../util/bytes.js";
import { ExitError, fatal, isErrno, strerror } from "../util/errors.js";
import { mkdirs } from "../util/fsutil.js";
import { basename, dirname, join } from "../util/paths.js";

const USAGE =
  "git init [-q | --quiet] [--bare] [--template=<template-directory>]\n" +
  "         [--separate-git-dir <git-dir>] [--object-format=<format>]\n" +
  "         [--ref-storage-format=<format>] [--object-storage-format=<format>]\n" +
  "         [-b <branch-name> | --initial-branch=<branch-name>]\n" +
  "         [--shared[=<permissions>]] [<directory>]";

export function init(c: Invocation): number {
  const { ctx } = c;
  let template: BStr | null = null;
  let bare = ctx.env["GIT_IMPLICIT_WORK_TREE"] === "0";
  let shared: BStr | null = null;
  let quiet = false;
  let separate: BStr | null = null;
  let branch: BStr | null = null;
  let format: BStr | null = null;
  let refFormat: BStr | null = null;
  let objectStorage: BStr | null = null;
  const p = new Options(ctx, [USAGE]);
  p.str("template", "template-directory", "directory from which templates will be used", (v) => (template = v));
  p.bool("bare", "create a bare repository", (v) => (bare = v));
  p.opt("shared", "permissions", "specify that the git repository is to be shared amongst several users", (v) => (shared = v ?? "group"), { noNeg: true });
  p.bool("q,quiet", "be quiet", (v) => (quiet = v));
  p.str("separate-git-dir", "gitdir", "separate git dir from working tree", (v) => (separate = v));
  p.str("b,initial-branch", "name", "override the name of the initial branch", (v) => (branch = v));
  p.str("object-format", "hash", "specify the hash algorithm to use", (v) => (format = v));
  p.str("ref-storage-format", "format", "specify the reference storage format to use", (v) => (refFormat = v));
  p.str("ref-format", "format", "alias of --ref-storage-format", (v) => (refFormat = v), { hidden: true });
  p.str("object-storage-format", "format", "specify the object storage format to use", (v) => (objectStorage = v));
  const args = p.parse(c.args);
  const outer = protectedConfig(ctx);
  checkSettings(ctx, outer);
  checkStorageSettings(ctx, outer);
  outer.get("core.logallrefupdates");
  outer.int("core.configlocktimeout");

  if (separate !== null && bare) throw fatal("options '--separate-git-dir' and '--bare' cannot be used together", "USAGE");
  const abs = (v: BStr): BStr => ctx.abs(v);
  const separateDir = separate === null ? null : realPlace(ctx, abs(separate));
  const templateDir = template === null || template === "" ? template : join(ctx.cwd, template);
  const sharedMode = shared === null ? null : (checkShared(shared), shared as BStr);

  let gitDir = ctx.env["GIT_DIR"];
  if (args.length === 1) {
    enter(c, args[0]!, sharedMode);
    if (bare) gitDir = ctx.cwd;
  } else if (args.length > 1) {
    ctx.err(`usage: ${USAGE}\n`);
    throw new ExitError(129);
  }

  let algo: HashAlgo | null = null;
  if (format !== null && !(algo = hashAlgo(format))) throw fatal(`unknown hash algorithm '${format}'`, "INVALID_ARGUMENT");
  let refs: StorageUri<RefFormat> | null = null;
  if (refFormat !== null && !(refs = parseRefStorage(refFormat))) {
    throw fatal(`unknown ref storage format specified via command line: '${refFormat}'`, "INVALID_ARGUMENT");
  }
  let objects: StorageUri<"files"> | null = null;
  if (objectStorage !== null && !(objects = parseObjectStorage(objectStorage))) {
    throw fatal(`unknown object storage format specified via command line: '${objectStorage}'`, "INVALID_ARGUMENT");
  }

  const envTree = ctx.env["GIT_WORK_TREE"];
  if (gitDir === undefined && bare) gitDir = ctx.cwd;
  if ((ctx.env["GIT_DIR"] === undefined || bare) && envTree !== undefined) {
    throw fatal("GIT_WORK_TREE (or --work-tree=<directory>) not allowed without specifying GIT_DIR (or --git-dir=<directory>)", "INVALID_ARGUMENT");
  }
  const named = gitDir ?? ".git";
  if (!bare) bare = gitDir !== undefined && looksBare(named, abs(named), ctx.cwd);

  let workTree: BStr | null = null;
  let recordWorkTree = false;
  if (!bare) {
    const beside = gitDir === undefined ? ctx.cwd : dirname(abs(gitDir));
    workTree = envTree !== undefined ? abs(envTree) : realPlace(ctx, beside);
    if (!ctx.fs.access(workTree, 1)) throw fatal(`Cannot access work tree '${envTree ?? workTree}': ${strerror({ code: ctx.fs.stat(workTree) ? "EACCES" : "ENOENT" })}`, "FATAL");
    recordWorkTree = envTree !== undefined && abs(named) !== (workTree === "/" ? "" : workTree) + "/.git";
  } else if (separateDir !== null) {
    throw fatal("--separate-git-dir incompatible with bare repository", "USAGE");
  } else if (envTree !== undefined) {
    workTree = abs(envTree);
    recordWorkTree = true;
  }

  const { repo, existed, shared: isShared } = initRepository(ctx, {
    gitDir: realPlace(ctx, abs(named)), workTree, separateDir, template: templateDir, defaultTemplate: defaultTemplateDir(), recordWorkTree, algo, refs, objects, branch, shared: sharedMode, quiet,
  });
  if (repo.workTree !== null) ctx.trace.repo(repo.workTree);
  if (!quiet) {
    const g = repo.gitDir.endsWith("/") ? repo.gitDir : repo.gitDir + "/";
    ctx.out(`${existed ? "Reinitialized existing" : "Initialized empty"}${isShared ? " shared" : ""} Git repository in ${g}\n`);
  }
  return 0;
}

function checkShared(v: BStr): void {
  if (/^0?[0-7]+$/.test(v) || /^(umask|group|all|world|everybody|true|yes|on|false|no|off|)$/i.test(v)) parseSharedMode(v);
  else throw fatal(`bad boolean config value '${v}' for 'arg'`, "INVALID_ARGUMENT");
}

/** Go to the directory for the new repository, making it when needed. */
function enter(c: Invocation, arg: BStr, shared: BStr | null): void {
  const { ctx } = c;
  const { fs } = ctx;
  const dir = ctx.abs(arg);
  const st = fs.stat(dir);
  if (!st) {
    try {
      if (!fs.stat(dirname(dir))) mkdirs(fs, dirname(dir));
      fs.mkdir(dir, shared !== null && parseSharedMode(shared) !== 0 ? 0o777 : undefined);
    } catch (e) {
      if (!isErrno(e, "EEXIST")) throw fatal(`cannot mkdir ${arg}: ${isErrno(e, "ENOTDIR") ? "File exists" : strerror(e)}`, "FATAL");
    }
  } else if (!isDir(st.mode)) throw fatal(`cannot mkdir ${arg}: File exists`, "FATAL");
  if (!fs.access(dir, 1)) throw fatal(`cannot chdir to ${arg}: Permission denied`, "FATAL");
  ctx.cwd = fs.realpath(dir);
}

/** Without a word from the user, a git directory that is not called ".git" is taken for a bare repository. */
function looksBare(named: BStr, dir: BStr, cwd: BStr): boolean {
  if (named === "." || dir === cwd) return true;
  return basename(dir) !== ".git";
}
