import { parseBool, parseConfig } from "../config/config.js";
import { ConfigFile } from "../config/edit.js";
import type { Oid } from "../objects/hash.js";
import { isDir } from "../platform/types.js";
import { newBranchName } from "../refs/branch.js";
import { REFTABLE_STUB, writeRefStubs } from "../refs/stubs.js";
import { Repository } from "../repository.js";
import { submoduleEnv } from "../submodule/repo.js";
import type { BStr } from "../util/bytes.js";
import { fatal, strerror } from "../util/errors.js";
import { exists, mkdirs, readOrNull, readText, removeTree, writeText } from "../util/fsutil.js";
import { basename, dirname } from "../util/paths.js";
import { originOfHead } from "./origin.js";
import { listWorktrees, refuseIfUsed, type LinkedWorktree } from "./linked.js";
import { deleteRecord, recordDir, usesRelativeLinks, writeLinks } from "./linked-links.js";
import { moveHead, resetFiles } from "./reset.js";
import { commitLine } from "./switch.js";

/** Making a linked work tree. */

export interface NewWorktree {
  /** As the user typed it. */
  path: BStr;
  /** What the commit was called, for filters that ask. */
  name: BStr;
  /** Null for a branch without commits. */
  commit: Oid | null;
  /** Short name of the branch to be on, a new one when there is no commit; null for none. */
  branch: BStr | null;
  /** 1: also a branch that is in use, and in place of a missing work tree. 2: of a locked one too. */
  force?: number;
  /** Write the files. */
  checkout?: boolean;
  /** Keep it locked, for this reason ("" for none). */
  lock?: BStr | null;
  relativePaths?: boolean;
  quiet?: boolean;
  progress?: boolean;
}

/** Name for the record of a work tree, close to `text` and usable as a part of a ref name. */
function recordName(text: BStr): BStr {
  const plain = text
    .replace(/\.{2,}/g, ".")
    .replace(/^\./, "-")
    .replace(/@\{/g, "@-")
    // eslint-disable-next-line no-control-regex
    .replace(/[\0-\x20\x7f~^:?*[\\]/g, "-");
  return plain.replace(/(\.lock)+$/, "") || "-";
}

function makeRecord(repo: Repository, name: BStr): BStr {
  const { fs } = repo.ctx;
  const all = `${repo.commonDir}/worktrees`;
  try {
    mkdirs(fs, all, (made) => repo.adjustShared(made, true));
  } catch (e) {
    throw fatal(`could not create directory of '${all}': ${strerror(e)}`);
  }
  for (let n = 0; ; n++) {
    const id = n === 0 ? name : `${name}${n}`;
    try {
      fs.mkdir(`${all}/${id}`, 0o777);
      repo.adjustShared(`${all}/${id}`, true);
      return id;
    } catch (e) {
      if (!exists(fs, `${all}/${id}`)) throw fatal(`could not create directory of '${all}/${id}': ${strerror(e)}`);
    }
  }
}

/** Make sure that nothing is at a path where a work tree is to go; forgets one that used to be there when forced. */
export function claimPath(repo: Repository, list: readonly LinkedWorktree[], path: BStr, o: { force: number; command: "add" | "move" }): void {
  const { fs } = repo.ctx;
  const abs = repo.ctx.abs(path);
  const shown = path.startsWith("/") ? path : repo.prefix + path;
  const st = fs.lstat(abs);
  if (st) {
    const at = fs.stat(abs);
    if (!at || !isDir(at.mode) || fs.readdir(abs).length > 0) throw fatal(`'${shown}' already exists`, "INVALID_ARGUMENT");
  }
  const old = list.find((w) => w.path === realTarget(repo, abs));
  if (!old || old.id === null) return;
  const locked = old.locked !== null;
  if (o.force > (locked ? 1 : 0)) return deleteRecord(repo, old.id);
  const { command } = o;
  if (locked) throw fatal(`'${shown}' is a missing but locked worktree;\nuse '${command} -f -f' to override, or 'unlock' and 'prune' or 'remove' to clear`);
  throw fatal(`'${shown}' is a missing but already registered worktree;\nuse '${command} -f' to override, or 'prune' or 'remove' to clear`);
}

/** Where something that may not exist yet would be, with the links on the way followed. */
function realTarget(repo: Repository, abs: BStr): BStr {
  const { fs } = repo.ctx;
  const missing: BStr[] = [];
  for (let at = abs; ; at = dirname(at)) {
    try {
      const real = fs.realpath(at);
      return missing.length ? `${real === "/" ? "" : real}/${missing.reverse().join("/")}` : real;
    } catch {
      if (at === "/" || at === "") return abs;
      missing.push(basename(at));
    }
  }
}

/** Settings and patterns that belong to a work tree and are wanted in a new one as well. */
function copySettings(repo: Repository, record: BStr): void {
  const { ctx, config } = repo;
  const copy = (name: BStr): boolean => {
    const data = readOrNull(ctx.fs, `${repo.gitDir}/${name}`);
    if (data === null) return false;
    mkdirs(ctx.fs, dirname(`${record}/${name}`));
    ctx.fs.writeFile(`${record}/${name}`, data);
    return true;
  };
  if (config.bool("core.sparsecheckout", false)) copy("info/sparse-checkout");
  if (!config.bool("extensions.worktreeconfig", false) || !copy("config.worktree")) return;
  const file = new ConfigFile(ctx, `${record}/config.worktree`);
  const has = parseConfig(readText(ctx.fs, file.path) ?? "");
  // Where the files of the other one are, and that it has none, does not hold here.
  if (parseBool(has.findLast((e) => e.key === "core.bare")?.value ?? "false") === true) file.unset("core.bare");
  if (has.some((e) => e.key === "core.worktree")) file.unset("core.worktree");
}

/** Make a work tree. Returns the status of the post-checkout hook. */
export async function addWorktree(repo: Repository, w: NewWorktree): Promise<number> {
  const { ctx } = repo;
  const { fs } = ctx;
  const path = ctx.abs(w.path);
  claimPath(repo, listWorktrees(repo), w.path, { force: w.force ?? 0, command: "add" });
  if (w.branch !== null && w.commit === null) newBranchName(repo, w.branch);
  else if (w.branch !== null && !w.force) refuseIfUsed(repo, `refs/heads/${w.branch}`);
  const id = makeRecord(repo, recordName(basename(path)));
  const record = recordDir(repo, id);
  const undo = (): void => {
    if (exists(fs, path)) removeTree(fs, path);
    removeTree(fs, record);
  };
  const forget = ctx.onExit(undo);
  try {
    // Without this, somebody pruning meanwhile would take the record away.
    writeText(fs, `${record}/locked`, "initializing\n");
    const made = connect(repo, record, path, w);
    const status = w.checkout === false ? 0 : await fill(made, w);
    if (w.lock === undefined || w.lock === null) fs.unlink(`${record}/locked`);
    else writeText(fs, `${record}/locked`, w.lock === "" ? "" : `${w.lock}\n`);
    return status;
  } catch (e) {
    undo();
    throw e;
  } finally {
    forget();
  }
}

/** A work tree without files, on the branch or commit it is to have. */
function connect(repo: Repository, record: BStr, path: BStr, w: NewWorktree): Repository {
  const { ctx } = repo;
  const { fs } = ctx;
  try {
    mkdirs(fs, path);
  } catch (e) {
    throw fatal(`could not create leading directories of '${w.path}/.git': ${strerror(e)}`);
  }
  writeLinks(repo, record, path, w.relativePaths ?? usesRelativeLinks(repo));
  writeText(fs, `${record}/commondir`, "../..\n");
  const inFiles = repo.layout.refFormat === "files";
  if (inFiles) {
    mkdirs(fs, `${record}/refs`);
    writeText(fs, `${record}/HEAD`, repo.algo.nullOid + "\n");
  } else writeRefStubs(ctx, record, record, REFTABLE_STUB, (p, d) => repo.adjustShared(p, d));
  copySettings(repo, record);
  const made = Repository.discover(ctx.derive({ cwd: path, env: submoduleEnv(ctx.env, null) }));
  if (!inFiles) made.refs.backend.init();
  if (w.branch !== null) made.refs.setSymref("HEAD", `refs/heads/${w.branch}`, { message: "" });
  else if (w.commit !== null) made.refs.update("HEAD", w.commit, undefined, { noDeref: true, message: "" });
  return made;
}

async function fill(repo: Repository, w: NewWorktree): Promise<number> {
  const { ctx } = repo;
  const { commit } = w;
  const lock = repo.lockIndex();
  try {
    const ix = repo.readIndex();
    if (!resetFiles(repo, ix, commit, "hard", { origin: originOfHead(repo), progress: w.progress })) throw fatal("Could not reset index file to revision 'HEAD'.");
    ix.writeTo(lock);
  } finally {
    lock.rollback();
  }
  if (commit === null) return 0;
  if (!w.quiet) ctx.out(`HEAD is now at ${commitLine(repo, commit)}\n`);
  moveHead(repo, commit, "HEAD");
  return (await repo.hook("post-checkout", [repo.algo.nullOid, commit, "1"], { env: { GIT_DIR: undefined } })) ?? 0;
}
