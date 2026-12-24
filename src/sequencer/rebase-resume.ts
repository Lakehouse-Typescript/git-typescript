import { runGit } from "../cli/nested.js";
import { reflogAction } from "../commit/create.js";
import { hasLocalChanges, resetHard } from "../merge/autostash.js";
import { clearRerere } from "../merge/rerere.js";
import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { bin, type BStr } from "../util/bytes.js";
import { ExitError, fatal, GitError, strerror } from "../util/errors.js";
import { removeFile } from "../util/fsutil.js";
import { resumePatches } from "./rebase-apply.js";
import { clearRebase, restoreAutostash } from "./rebase-finish.js";
import { RebaseState } from "./rebase-state.js";
import { Rebase } from "./rebase.js";
import { Site } from "./site.js";
import { TodoEditor } from "./todo-edit.js";

/** Going on with a rebase that stopped, or giving it up. */

export type RebaseAction = "continue" | "skip" | "abort" | "quit" | "edit-todo" | "show-current-patch";

/** Whatever was going on here is over. */
function forgetEverything(repo: Repository): void {
  for (const f of ["MERGE_HEAD", "MERGE_MODE", "MERGE_MSG", "MERGE_LABELS", "MERGE_RR", "SQUASH_MSG"]) removeFile(repo.ctx.fs, repo.gitPath(f));
  for (const ref of ["CHERRY_PICK_HEAD", "REVERT_HEAD"]) if (repo.refs.note(ref) !== null) repo.refs.setNote(ref, null);
  for (const ref of ["AUTO_MERGE", "REBASE_HEAD"]) repo.refs.setNote(ref, null);
}

export async function resumeRebase(repo: Repository, action: RebaseAction): Promise<number> {
  const { ctx } = repo;
  const patches = new RebaseState(repo, "rebase-apply");
  const state = patches.exists ? patches : new RebaseState(repo);
  if (!state.exists) throw fatal("no rebase in progress", "NOT_IN_PROGRESS");
  const merges = state.name === "rebase-merge";
  if (action === "edit-todo") {
    if (!merges) throw fatal("The --edit-todo action can only be used during interactive rebase.");
    return new TodoEditor(repo, state).again();
  }
  if (action === "show-current-patch") {
    const args = merges ? ["show", "REBASE_HEAD", "--"] : ["am", "--show-current-patch"];
    return (await runGit(ctx, args, { cwd: repo.workTree ?? ctx.cwd, stdout: "inherit" })).status === 0 ? 0 : 1;
  }
  if (action === "quit") {
    await restoreAutostash(repo, state, true);
    clearRebase(repo, state);
    return 0;
  }
  if (action === "continue") {
    if (merges && repo.head() === null) throw fatal("Cannot read HEAD");
    refuseUnresolved(repo);
  }
  if (action !== "continue") clearRerere(repo);
  if (action === "skip") {
    if (repo.head() === null) {
      repo.ctx.error("could not determine HEAD revision");
      throw fatal("could not discard worktree changes");
    }
    resetHard(repo);
    forgetEverything(repo);
  }
  const { before, branch } = basics(repo, state);
  if (action === "abort") return abort(repo, state, before, branch);
  if (!merges) return resumePatches(repo, state, action === "skip" ? "--skip" : "--resolved");
  return new Rebase(repo, state, state.loadOptions()).proceed(action === "skip");
}

/** Files every rebase has. Ends the command when one is missing. */
function basics(repo: Repository, state: RebaseState): { before: Oid; branch: BStr } {
  const need = (name: string): BStr => {
    try {
      return bin(repo.ctx.fs.readFile(state.path(name))).replace(/\n$/, "");
    } catch (e) {
      repo.ctx.warning(`could not read '${repo.shownGitPath(`${state.name}/${name}`)}': ${strerror(e)}`);
      throw new ExitError(1);
    }
  };
  const branch = need("head-name");
  need("onto");
  return { branch, before: need(state.has("orig-head") ? "orig-head" : "head") };
}

function refuseUnresolved(repo: Repository): void {
  const site = new Site(repo);
  site.refresh();
  const paths = [...new Set(site.ix.rows.filter((e) => e.stage > 0).map((e) => e.path))];
  if (!paths.length && !hasLocalChanges(repo, site.ix, site.wt).unstaged) return;
  if (paths.length) repo.ctx.because("MERGE_CONFLICT");
  for (const p of paths) repo.ctx.out(`${p}: needs merge\n`);
  repo.ctx.out("You must edit all merge conflicts and then\nmark them as resolved using git add\n");
  throw new ExitError(1);
}

async function abort(repo: Repository, state: RebaseState, before: Oid, branch: BStr): Promise<number> {
  const site = new Site(repo);
  const stay = (): Error => fatal(`could not move back to ${before}`);
  if (!site.reset(repo.node(before).tree)) throw stay();
  const action = `${reflogAction(repo, "rebase")} (abort): returning to ${branch.startsWith("refs/") ? branch : before}`;
  try {
    if (branch.startsWith("refs/")) {
      if (repo.refs.oid(branch) !== before) repo.refs.update(branch, before, undefined, { message: action });
      repo.refs.setSymref("HEAD", branch, { message: action });
    } else repo.refs.update("HEAD", before, undefined, { noDeref: true, message: action });
  } catch (e) {
    if (!(e instanceof GitError)) throw e;
    repo.ctx.error(e.message);
    throw stay();
  }
  forgetEverything(repo);
  await restoreAutostash(repo, state);
  clearRebase(repo, state);
  return 0;
}
