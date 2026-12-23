import type { Repository } from "../repository.js";
import { revisions } from "../revision/parse.js";
import { busyWith, listWorktrees } from "../worktree/linked.js";
import type { BStr } from "../util/bytes.js";
import { fatal, GitError } from "../util/errors.js";
import { badBranchName, branchName, newBranchName } from "./branch.js";
import { isValidRefName } from "./names.js";

/** Rename or copy a branch together with its log, its settings and the HEADs that are on it. */
export function moveBranch(repo: Repository, fromText: BStr, toText: BStr, o: { copy?: boolean; force?: boolean } = {}): void {
  const { ctx, refs } = repo;
  const good = branchName(repo, fromText);
  const from = good ?? fromText;
  // Branches with names no longer allowed can still be moved away.
  if (good === null && (!isValidRefName(`refs/heads/${from}`) || !refs.exists(`refs/heads/${from}`))) {
    throw badBranchName(repo, `invalid branch name: '${from}'`);
  }
  const old = `refs/heads/${from}`;
  const trees = listWorktrees(repo);
  const unborn = refs.oid(old) === null;
  if (unborn && (o.copy || !trees.some((w) => w.branch === old))) {
    const shown = /^@?@\{(u|upstream)\}$/i.test(fromText) ? fromText : from;
    throw fatal(trees.some((w) => w.branch === old) ? `no commit on branch '${from}' yet` : `no branch named '${shown}'`, "REF_NOT_FOUND");
  }
  // Moving a branch onto itself renews its log entry and nothing else.
  const same = good !== null && (toText === from || (revisions(repo).expandBranch(toText, { local: true }) ?? toText) === from);
  const to = same ? from : newBranchName(repo, toText, o.force);
  const next = `refs/heads/${to}`;
  if (!o.copy) {
    for (const w of trees) {
      const busy = w.detached ? busyWith(repo, w, old) : null;
      if (busy !== null) throw fatal(`branch ${old} is being ${busy === "rebase" ? "rebased" : "bisected"} at ${w.path}`, "REF_CONFLICT");
    }
  }
  const message = `Branch: ${o.copy ? "copied" : "renamed"} ${old} to ${next}`;
  if (!unborn) {
    try {
      refs.move(old, next, { message, copy: o.copy ?? false });
    } catch (e) {
      if (!(e instanceof GitError)) throw e;
      throw new GitError(e.code, `branch ${o.copy ? "copy" : "rename"} failed`, { cause: e, detail: e.message });
    }
  }
  if (!o.copy) {
    let stuck = false;
    for (const w of trees) {
      if (w.branch !== old) continue;
      try {
        (w.current ? refs : repo.openRefs(w.gitDir)).setSymref("HEAD", next, { message });
      } catch (e) {
        if (!(e instanceof GitError)) throw e;
        ctx.error(e.message);
        ctx.error(`HEAD of working tree ${w.path} is not updated`);
        stuck = true;
      }
    }
    if (stuck) throw fatal(`branch renamed to ${to}, but HEAD is not updated`);
  }
  if (good === null) ctx.warning(o.copy ? `created a copy of a misnamed branch '${from}'` : `renamed a misnamed branch '${from}' away`);
  if (same) return;
  try {
    repo.configFile.renameSection(`branch.${from}`, `branch.${to}`, { copy: o.copy ?? false });
  } catch (e) {
    if (!(e instanceof GitError)) throw e;
    throw new GitError(e.code, `branch is ${o.copy ? "copied" : "renamed"}, but update of config-file failed`, { cause: e, detail: e.message.replace(/: [^:]*$/, "") });
  }
  repo.reloadConfig();
}
