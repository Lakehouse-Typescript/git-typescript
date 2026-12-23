import type { SubmoduleIgnore } from "../diff/options.js";
import { DIRTY_COMMITS, DIRTY_MODIFIED, DIRTY_UNTRACKED } from "../diff/types.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { fatal, GitError } from "../util/errors.js";
import { collectStatus } from "../worktree/status.js";
import { WorkTree } from "../worktree/worktree.js";
import { submodules } from "./modules.js";
import { checkDotGit, openSubmodule } from "./repo.js";

/** submodule.<name>.ignore for a path, from the configuration or .gitmodules. */
export function submoduleIgnoreRule(repo: Repository, path: BStr): SubmoduleIgnore | null {
  const s = submodules(repo).byPath(path);
  if (s?.badIgnore != null) throw fatal(`bad --ignore-submodules argument: ${s.badIgnore}`);
  return s?.ignore ?? null;
}

/** Condition of the checked-out files of a submodule, as DIRTY_ flags without DIRTY_COMMITS. "always" looks for untracked files even where they are hidden. */
export function submoduleDirt(repo: Repository, path: BStr, untracked: boolean | "always"): number {
  checkDotGit(repo, path);
  const sub = openSubmodule(repo, path);
  if (!sub || sub.workTree === null) return 0;
  try {
    const wt = new WorkTree(sub);
    const show = sub.config.get("status.showuntrackedfiles");
    const hide = !untracked || (untracked !== "always" && show !== null && /^(no|false|off|0)$/i.test(show));
    const ix = sub.readIndex();
    wt.refresh(ix);
    const s = collectStatus(sub, ix, wt, { untracked: hide ? "no" : "normal", renames: false });
    let flags = s.untracked.length ? DIRTY_UNTRACKED : 0;
    if (s.staged.length || s.unmerged.size) flags |= DIRTY_MODIFIED;
    for (const p of s.unstaged) {
      const { dirty } = p.two;
      // A nested submodule that only holds stray files counts as holding stray files.
      flags |= dirty && !(dirty & (DIRTY_MODIFIED | DIRTY_COMMITS)) ? DIRTY_UNTRACKED : DIRTY_MODIFIED;
    }
    return flags;
  } catch (e) {
    if (!(e instanceof GitError)) throw e;
    repo.ctx.err(`fatal: ${e.message}\n`);
    throw fatal(`'git status --porcelain=2' failed in submodule ${path}`);
  }
}
