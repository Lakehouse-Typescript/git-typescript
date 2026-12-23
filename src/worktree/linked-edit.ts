import { S_IFGITLINK } from "../platform/types.js";
import { Repository } from "../repository.js";
import { isPopulated, submoduleEnv } from "../submodule/repo.js";
import type { BStr } from "../util/bytes.js";
import { fatal, strerror } from "../util/errors.js";
import { exists, isDirectory, readDirOrEmpty, removeTree, writeText } from "../util/fsutil.js";
import { basename, isAbs, isInside } from "../util/paths.js";
import { claimPath } from "./linked-add.js";
import { deleteRecord, linkTarget, readLink, recordDir, recordedPath, samePlace, usesRelativeLinks, writeLinks, type GitFile } from "./linked-links.js";
import { findWorktree, listWorktrees, pruneVerdict, registeredGitFile, type LinkedWorktree } from "./linked.js";
import { collectStatus } from "./status.js";
import { WorkTree } from "./worktree.js";

/** Locking, moving, removing and mending linked work trees. */

export type Linked = LinkedWorktree & { id: BStr };

/** The work tree a user means; never the main one, for which `refuse` has the message. */
export function pickLinked(repo: Repository, list: readonly LinkedWorktree[], arg: BStr, refuse: (arg: BStr) => string): Linked {
  const w = findWorktree(repo, list, arg);
  if (w === null) throw fatal(`'${arg}' is not a working tree`, "NOT_FOUND");
  if (w.id === null) throw fatal(refuse(arg));
  return w as Linked;
}
const isMain = (arg: BStr): string => `'${arg}' is a main working tree`;

export function lockWorktree(repo: Repository, arg: BStr, reason: BStr): void {
  const w = pickLinked(repo, listWorktrees(repo), arg, () => "The main working tree cannot be locked or unlocked");
  if (w.locked !== null) throw fatal(w.locked === "" ? `'${arg}' is already locked` : `'${arg}' is already locked, reason: ${w.locked}`);
  writeText(repo.ctx.fs, `${w.gitDir}/locked`, reason === "" ? "" : `${reason}\n`);
}

export function unlockWorktree(repo: Repository, arg: BStr): void {
  const w = pickLinked(repo, listWorktrees(repo), arg, () => "The main working tree cannot be locked or unlocked");
  if (w.locked === null) throw fatal(`'${arg}' is not locked`);
  repo.ctx.fs.unlink(`${w.gitDir}/locked`);
}

function refuseLocked(w: Linked, command: "move" | "remove", force: number): void {
  if (w.locked === null || force > 1) return;
  const why = w.locked === "" ? ";" : `, lock reason: ${w.locked}`;
  throw fatal(`cannot ${command} a locked working tree${why}\nuse '${command} -f -f' to override or unlock first`);
}

/** Make sure that the files at a recorded path are those of the record. */
function checkLinks(repo: Repository, w: Linked, command: "move" | "remove"): void {
  const no = (why: string): Error => fatal(`validation failed, cannot ${command} working tree: ${why}`);
  const file = registeredGitFile(repo, w.id) ?? `${w.path}/.git`;
  const link = readLink(repo, file);
  if (link.ok) {
    if (!samePlace(repo, link.target, w.gitDir)) throw no(`'${w.path}' does not point back to '${repo.show(w.gitDir)}'`);
  } else if (link.problem === "missing") throw no(`'${file}' does not exist`);
  else throw no(`'${file}' is not a .git file, error code ${link.code}`);
}

const openLinked = (repo: Repository, w: Linked): Repository => Repository.discover(repo.ctx.derive({ cwd: w.path, env: submoduleEnv(repo.ctx.env, null) }));

function refuseSubmodules(repo: Repository, w: Linked): void {
  const refuse = (): Error => fatal("working trees containing submodules cannot be moved or removed");
  if (isDirectory(repo.ctx.fs, `${w.gitDir}/modules`)) throw refuse();
  const there = openLinked(repo, w);
  for (const e of there.readIndex().entries) if (e.mode === S_IFGITLINK && isPopulated(there, e.path)) throw refuse();
}

/** Returns nothing; throws when the work tree stays where it is. */
export function moveWorktree(repo: Repository, from: BStr, to: BStr, o: { force: number; relativePaths?: boolean }): void {
  const { fs } = repo.ctx;
  const list = listWorktrees(repo);
  const w = pickLinked(repo, list, from, isMain);
  let target = to.replace(/\/+$/, "") || to;
  if (isDirectory(fs, repo.ctx.abs(target))) target = `${target === "/" ? "" : target}/${basename(w.path)}`;
  refuseLocked(w, "move", o.force);
  claimPath(repo, list, target, { force: o.force, command: "move" });
  checkLinks(repo, w, "move");
  refuseSubmodules(repo, w);
  const abs = repo.ctx.abs(target);
  try {
    fs.rename(w.path, abs);
  } catch (e) {
    throw fatal(`failed to move '${w.path}' to '${target}': ${strerror(e)}`);
  }
  writeLinks(repo, w.gitDir, abs, o.relativePaths ?? usesRelativeLinks(repo));
}

/** Changes and files of its own that would be lost with a work tree. */
function isClean(repo: Repository, w: Linked): boolean {
  const there = openLinked(repo, w);
  const ix = there.readIndex();
  const wt = new WorkTree(there, () => ix);
  wt.refresh(ix);
  const s = collectStatus(there, ix, wt, { ignoreSubmodules: "none", renames: false });
  return s.staged.length + s.unstaged.length + s.unmerged.size + s.untracked.length === 0;
}

export function removeWorktree(repo: Repository, arg: BStr, force: number): void {
  const { fs } = repo.ctx;
  const w = pickLinked(repo, listWorktrees(repo), arg, isMain);
  refuseLocked(w, "remove", force);
  if (exists(fs, w.path)) {
    checkLinks(repo, w, "remove");
    if (force === 0) {
      refuseSubmodules(repo, w);
      if (!isClean(repo, w)) throw fatal(`'${arg}' contains modified or untracked files, use --force to delete it`);
    }
    try {
      removeTree(fs, w.path);
    } catch (e) {
      throw fatal(`failed to delete '${w.path}': ${strerror(e)}`);
    }
  }
  deleteRecord(repo, w.id);
}

export interface PruneOptions {
  /** Only what was not used since then, in seconds. */
  expire?: number;
  dryRun?: boolean;
  onPrune?: (id: BStr, reason: BStr) => void;
}

/** Forget the work trees whose files are gone. */
export function pruneWorktrees(repo: Repository, o: PruneOptions = {}): void {
  const drop = (id: BStr, reason: BStr): void => {
    o.onPrune?.(id, reason);
    if (!o.dryRun) deleteRecord(repo, id);
  };
  const kept: { id: BStr | null; file: BStr }[] = [{ id: null, file: `${listWorktrees(repo)[0]!.path}/.git` }];
  for (const { name } of readDirOrEmpty(repo.ctx.fs, `${repo.commonDir}/worktrees`)) {
    const v = pruneVerdict(repo, name, o.expire ?? Number.MAX_SAFE_INTEGER);
    if (v.prune) drop(name, v.reason);
    else if (v.path !== null) kept.push({ id: name, file: v.path });
  }
  // Two records of one place: the main work tree stays, then the first name.
  kept.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.id === null || (b.id !== null && a.id < b.id) ? -1 : 1));
  for (const [i, k] of kept.entries()) if (i > 0 && kept[i - 1]!.file === k.file && k.id !== null) drop(k.id, "duplicate entry");
}

export interface RepairReport {
  /** Something was wrong and has been put right. */
  fixed(what: BStr, path: BStr): void;
  /** It could not be put right. */
  failed(what: BStr, path: BStr): void;
}

/** Point the ".git" files of all known work trees back to their records. */
export function repairGitFiles(repo: Repository, report: RepairReport, useRelative = usesRelativeLinks(repo)): void {
  const { fs } = repo.ctx;
  for (const { name: id } of readDirOrEmpty(fs, `${repo.commonDir}/worktrees`)) {
    const file = registeredGitFile(repo, id);
    if (file === null || !file.endsWith("/.git")) continue;
    const path = file.slice(0, -5);
    const st = fs.stat(path);
    if (!st) continue;
    if (!isDirectory(fs, path)) {
      report.failed("not a directory", path);
      continue;
    }
    const record = recordDir(repo, id);
    const link = readLink(repo, file);
    const wrong = !link.ok ? (link.problem === "not a file" ? null : ".git file broken") : wrongLink(repo, record, link, useRelative);
    if (wrong === null) report.failed(".git is not a file", path);
    else if (wrong !== "") {
      report.fixed(wrong, path);
      writeLinks(repo, record, path, useRelative);
    }
  }
}
function wrongLink(repo: Repository, record: BStr, link: GitFile & { ok: true }, useRelative: boolean): string {
  if (!samePlace(repo, link.target, record)) return ".git file incorrect";
  return isAbs(link.written) === useRelative ? ".git file absolute/relative path mismatch" : "";
}

/** The record that the ".git" file of a moved work tree belongs to; a reason when it cannot be told. */
function recordOf(repo: Repository, file: BStr): { record: BStr } | { problem: string } {
  const link = readLink(repo, file);
  if (!link.ok && link.problem === "not a file") return { problem: ".git is not a file" };
  if (!link.ok && link.target === undefined) return { problem: ".git file broken" };
  const target = link.target!;
  const m = /\/worktrees\/([^/]+)$/.exec(target);
  const own = m ? recordDir(repo, m[1]!) : null;
  if (link.ok && m && isInside(repo.commonDir, target)) return { record: target };
  if (own !== null && isDirectory(repo.ctx.fs, own)) return { record: own };
  return link.ok && m ? { record: target } : { problem: ".git file does not reference a repository" };
}

/** Point the record of a work tree that has been moved to where it is now. */
export function repairRecord(repo: Repository, arg: BStr, report: RepairReport, useRelative = usesRelativeLinks(repo)): void {
  const { fs } = repo.ctx;
  let path: BStr;
  try {
    path = fs.realpath(repo.ctx.abs(arg));
  } catch {
    return report.failed("not a valid path", arg);
  }
  const main = listWorktrees(repo)[0]!;
  if (path === main.path || path === main.gitDir) return;
  const file = `${path}/.git`;
  const found = recordOf(repo, file);
  if ("problem" in found) return report.failed(`unable to locate repository; ${found.problem}`, file);
  const { record } = found;
  const written = recordedPath(repo, record);
  let wrong: string | null = null;
  if (written === null) wrong = "gitdir unreadable";
  else if (isAbs(written) === useRelative) wrong = "gitdir absolute/relative path mismatch";
  else if (!samePlace(repo, linkTarget(record, written), file)) wrong = "gitdir incorrect";
  if (wrong === null) return;
  report.fixed(wrong, `${record}/gitdir`);
  writeLinks(repo, record, path, useRelative);
}
