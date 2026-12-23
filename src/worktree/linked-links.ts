import { isDir, isReg } from "../platform/types.js";
import type { Repository } from "../repository.js";
import { isGitDir } from "../setup.js";
import type { BStr } from "../util/bytes.js";
import { trimEndBytes } from "../util/bytes.js";
import { fatal, strerror } from "../util/errors.js";
import { exists, readDirOrEmpty, readText, removeTree, writeText } from "../util/fsutil.js";
import { dirname, isAbs, normalizeAbs, relative, resolve } from "../util/paths.js";

/** The two files that tie a linked work tree to its record: <tree>/.git and worktrees/<id>/gitdir. */

export const recordDir = (repo: Repository, id: BStr): BStr => `${repo.commonDir}/worktrees/${id}`;

/** Whether links are written as relative paths. */
export function usesRelativeLinks(repo: Repository): boolean {
  return repo.config.bool("worktree.userelativepaths", false);
}

function realpathOr(repo: Repository, path: BStr): BStr {
  try {
    return repo.ctx.fs.realpath(path);
  } catch {
    return path;
  }
}

/** Older versions cannot follow relative links, so the repository says that it has them. */
function announceRelativeLinks(repo: Repository): void {
  if (repo.layout.extensions.has("relativeworktrees")) return;
  const file = repo.configFile;
  if (repo.layout.version < 1) file.set("core.repositoryformatversion", "1");
  file.set("extensions.relativeWorktrees", "true");
  repo.reloadConfig();
}

/** Tie the work tree at `path` (absolute) to a record. */
export function writeLinks(repo: Repository, record: BStr, path: BStr, useRelative: boolean): void {
  const { fs } = repo.ctx;
  const tree = realpathOr(repo, path);
  const dir = realpathOr(repo, record);
  if (useRelative) announceRelativeLinks(repo);
  writeText(fs, `${dir}/gitdir`, `${useRelative ? relative(dir, tree) : tree}/.git\n`);
  writeText(fs, `${path}/.git`, `gitdir: ${useRelative ? relative(tree, dir) : dir}\n`);
}

export type GitFile = { ok: true; target: BStr; written: BStr } | { ok: false; problem: "missing" | "not a file" | "broken"; code: number; target?: BStr };

/** What a ".git" file says. The codes are what users see in messages about files that are no good. */
export function readLink(repo: Repository, file: BStr): GitFile {
  const { ctx } = repo;
  const { fs } = ctx;
  const no = (code: number, target?: BStr): GitFile => ({ ok: false, problem: "broken", code, target });
  if (!exists(fs, file)) return { ok: false, problem: "missing", code: 1 };
  const st = fs.stat(file);
  if (!st) return no(9);
  if (!isReg(st.mode)) return { ok: false, problem: "not a file", code: isDir(st.mode) ? 10 : 2 };
  if (st.size > 1 << 20) return no(8);
  let text: BStr;
  try {
    text = readText(fs, file) ?? "";
  } catch {
    return no(3);
  }
  if (!text.startsWith("gitdir: ")) return no(5);
  const written = text.slice(8).replace(/[\r\n]+$/, "");
  if (written === "") return no(6);
  const target = resolve(dirname(file), written);
  return isGitDir(ctx, target) ? { ok: true, target, written } : no(7, target);
}

/** Path in worktrees/<id>/gitdir as it was written; null when there is none. */
export function recordedPath(repo: Repository, record: BStr): BStr | null {
  try {
    const t = readText(repo.ctx.fs, `${record}/gitdir`);
    return t === null ? null : trimEndBytes(t);
  } catch {
    return null;
  }
}

export const samePlace = (repo: Repository, a: BStr, b: BStr): boolean => a === b || realpathOr(repo, a) === realpathOr(repo, b);
export const linkTarget = (record: BStr, written: BStr): BStr => (isAbs(written) ? normalizeAbs(written) : resolve(record, written));

/** Forget a linked work tree, and the directory of the records with the last one. */
export function deleteRecord(repo: Repository, id: BStr): void {
  const { fs } = repo.ctx;
  const dir = recordDir(repo, id);
  try {
    removeTree(fs, dir);
  } catch (e) {
    throw fatal(`failed to delete '${dir}': ${strerror(e)}`);
  }
  const all = `${repo.commonDir}/worktrees`;
  if (readDirOrEmpty(fs, all).length === 0) {
    try {
      fs.rmdir(all);
    } catch {
      // Somebody else added one meanwhile, or removed it already.
    }
  }
}
