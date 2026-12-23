import { makeEntry, type Index } from "../index/index.js";
import type { Oid } from "../objects/hash.js";
import { modeStr } from "../objects/tree.js";
import { S_IFGITLINK, S_IFLNK, S_IFMT, S_IFREG } from "../platform/types.js";
import type { Repository } from "../repository.js";
import { EMPTY, type BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { isBinary } from "../worktree/convert.js";
import type { WorkTree } from "../worktree/worktree.js";
import { blobToMerge } from "./driver.js";
import { merge3 } from "./merge3.js";
import { conflictStyle } from "./options.js";

/** Settling one unmerged path without any knowledge of renames, as the resolve and octopus strategies do. */

export interface FileState {
  oid: Oid;
  mode: number;
}
export type FileStates = readonly [base: FileState | null, ours: FileState | null, theirs: FileState | null];

const kind = (s: FileState): number => s.mode & S_IFMT;

/** The three states of an unmerged path. */
export function statesOf(ix: Index, path: BStr): FileStates {
  const [b, o, t] = ix.stages(path);
  return [b, o, t];
}

/** Resolve a path in index and work tree. False for a conflict; what there is to say has been printed. */
export function mergeOneFile(repo: Repository, ix: Index, wt: WorkTree, path: BStr, [base, ours, theirs]: FileStates): boolean {
  const { ctx } = repo;
  const complain = (...lines: BStr[]): false => {
    ctx.stdout.flush();
    ctx.err(lines.map((l) => `ERROR: ${l}\n`).join(""));
    return false;
  };
  /** Record a version and write its file. */
  const take = (s: FileState): boolean => {
    const e = makeEntry(path, s.mode, s.oid);
    ix.add(e);
    return wt.checkout(e, { force: true });
  };

  if (base && [ours, theirs].every((s) => s === null || s.oid === base.oid) && !(ours && theirs)) {
    if ((!theirs && ours?.mode !== base.mode) || (!ours && theirs?.mode !== base.mode)) {
      return complain(`File ${path} deleted on one branch but had its`, "permissions changed on the other.");
    }
    if (ours) {
      ctx.out(`Removing ${path}\n`);
      if (isFile(wt, path)) wt.remove(path);
    }
    return settleMissing(ix, wt, path);
  }
  if (!base && ours && !theirs) {
    ix.add(makeEntry(path, ours.mode, ours.oid));
    return true;
  }
  if (!base && theirs && !ours) {
    ctx.out(`Adding ${path}\n`);
    if (isFile(wt, path)) return complain(`untracked ${path} is overwritten by the merge.`);
    return take(theirs);
  }
  if (!base && ours && theirs && ours.oid === theirs.oid) {
    if (ours.mode !== theirs.mode) {
      return complain(`File ${path} added identically in both branches,`, `but permissions conflict ${modeStr(ours.mode)}->${modeStr(theirs.mode)}.`);
    }
    ctx.out(`Adding ${path}\n`);
    return take(ours);
  }
  if (!ours || !theirs) return complain(`${path}: Not handling case ${base?.oid ?? ""} -> ${ours?.oid ?? ""} -> ${theirs?.oid ?? ""}`);

  if (kind(ours) === S_IFLNK || kind(theirs) === S_IFLNK) return complain(`${path}: Not merging symbolic link changes.`);
  if (kind(ours) === S_IFGITLINK || kind(theirs) === S_IFGITLINK) return complain(`${path}: Not merging conflicting submodule changes.`);
  ctx.out(base ? `Auto-merging ${path}\n` : `Added ${path} in both, but differently.\n`);
  return mergeContent(repo, ix, wt, path, base, ours, theirs, complain);
}

function mergeContent(repo: Repository, ix: Index, wt: WorkTree, path: BStr, base: FileState | null, ours: FileState, theirs: FileState, complain: (l: BStr) => false): boolean {
  const { ctx } = repo;
  const [b, x, y] = [base ? blobToMerge(repo, base.oid) : EMPTY, blobToMerge(repo, ours.oid), blobToMerge(repo, theirs.oid)];
  const [name, baseName, other] = [label(repo), label(repo), label(repo)];
  let text = x;
  let conflicts = true;
  if ([b, x, y].some(isBinary)) ctx.error(`Cannot merge binary files: ${name}`);
  else {
    const m = merge3(b, x, y, { level: "zealous-alnum", style: conflictStyle(repo.config), labels: { ours: name, base: baseName, theirs: other } });
    text = m.text;
    conflicts = m.conflicts > 0;
  }
  // The mode comes from our side, the merged content replaces what was written with it.
  wt.checkout(makeEntry(path, ours.mode, ours.oid, 2), { force: true });
  ctx.fs.writeFile(wt.abs(path), text);
  const why: BStr[] = [];
  if (conflicts) why.push("content conflict");
  if (ours.mode !== theirs.mode) why.push(`permissions conflict: ${base ? modeStr(base.mode) : ""}->${modeStr(ours.mode)},${modeStr(theirs.mode)}`);
  if (why.length) return complain(`${why.join(", ")} in ${path}`);
  ix.add(wt.entryFor(ix, path, wt.lstat(path)!));
  return true;
}

/** Names like those of the temporary files other implementations merge from. */
function label(repo: Repository): BStr {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  return `.merge_file_${[...repo.ctx.platform.randomBytes(6)].map((n) => chars[n % chars.length]).join("")}`;
}

const isFile = (wt: WorkTree, path: BStr): boolean => {
  const st = wt.lstat(path);
  return st !== null && (st.mode & S_IFMT) === S_IFREG;
};

/** Forget a path; a file that is there all the same is what counts from now on. */
function settleMissing(ix: Index, wt: WorkTree, path: BStr): boolean {
  const st = wt.lstat(path);
  if (st && isFile(wt, path)) {
    ix.add(wt.entryFor(ix, path, st));
    return true;
  }
  if (st && !wt.behindSymlink(path)) {
    wt.repo.ctx.error(`${path}: is a directory - add files inside instead`);
    throw fatal(`Unable to process path ${path}`);
  }
  ix.remove(path);
  return true;
}
