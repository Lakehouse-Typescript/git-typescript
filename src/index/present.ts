import type { Repository } from "../repository.js";
import { isDir } from "../platform/types.js";
import type { BStr } from "../util/bytes.js";
import type { Index } from "./index.js";
import { isFolded } from "./sparse-index.js";

/**
 * In a sparse checkout, files that should be absent but are there count as
 * checked out, unless sparse.expectFilesOutsideOfPatterns says they are expected.
 */
export function noticePresentFiles(repo: Repository, ix: Index): void {
  if (repo.workTree === null || !repo.config.bool("core.sparsecheckout", false)) return;
  const { fs } = repo.ctx;
  const root = repo.workTree + "/";
  let gone: BStr | null = null;
  let there = "";
  if (ix.rows.some((e) => isFolded(e) && isDir(fs.lstat(root + e.path.slice(0, -1))?.mode ?? 0))) ix.unfold();
  if (repo.config.bool("sparse.expectfilesoutsideofpatterns", false)) return;
  for (const e of ix.rows) {
    if (!e.skipWorktree || isFolded(e)) continue;
    if (gone !== null && e.path.startsWith(gone)) continue;
    gone = null;
    // Find the topmost missing directory once instead of asking for every file in it.
    for (let s = e.path.indexOf("/"); s >= 0; s = e.path.indexOf("/", s + 1)) {
      const dir = e.path.slice(0, s + 1);
      if (there.startsWith(dir)) continue;
      const st = fs.lstat(root + dir.slice(0, -1));
      if (st && isDir(st.mode)) there = dir;
      else {
        gone = dir;
        break;
      }
    }
    if (gone === null && fs.lstat(root + e.path)) e.skipWorktree = false;
  }
}
