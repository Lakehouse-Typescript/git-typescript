import { commentLines, scissorsNotice } from "../commit/message.js";
import type { Index } from "../index/index.js";
import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { removeFile, writeText } from "../util/fsutil.js";

/** The files that let `git commit` finish a merge. */

export function writeMergeState(repo: Repository, o: { heads: readonly Oid[]; noFastForward: boolean; message: BStr }): void {
  const { fs } = repo.ctx;
  writeText(fs, repo.gitPath("MERGE_HEAD"), o.heads.map((h) => h + "\n").join(""));
  writeText(fs, repo.gitPath("MERGE_MODE"), o.noFastForward ? "no-ff" : "");
  writeMergeMessage(repo, o.message);
}

export function writeMergeMessage(repo: Repository, text: BStr): void {
  writeText(repo.ctx.fs, repo.gitPath("MERGE_MSG"), text);
}

/** The merge is over, or there was nothing to merge. */
export function clearMergeState(repo: Repository): void {
  for (const f of ["MERGE_HEAD", "MERGE_RR", "MERGE_MSG", "MERGE_MODE", "MERGE_LABELS"]) removeFile(repo.ctx.fs, repo.gitPath(f));
  repo.refs.setNote("AUTO_MERGE", null);
}

/** Comment that lists the paths in conflict, to go below the message of the coming commit. */
export function conflictNote(ix: Index, scissors: boolean, prefix: BStr): BStr {
  const paths = [...new Set(ix.rows.filter((e) => e.stage !== 0).map((e) => e.path))];
  const list = commentLines(`Conflicts:\n${paths.map((p) => `\t${p}\n`).join("")}`, prefix);
  return `\n${scissors ? `${scissorsNotice(prefix)}${prefix}\n` : ""}${list}`;
}

