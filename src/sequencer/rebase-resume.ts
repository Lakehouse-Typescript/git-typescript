import { runGit } from "../cli/nested.js";
import { reflogAction } from "../commit/create.js";
import { hasLocalChanges } from "../merge/autostash.js";
import { clearRerere } from "../merge/rerere.js";
import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { bin, type BStr } from "../util/bytes.js";
import { ExitError, fatal, strerror } from "../util/errors.js";
import { removeFile } from "../util/fsutil.js";
import { resumePatches } from "./rebase-apply.js";
import { clearRebase, restoreAutostash } from "./rebase-finish.js";
import { RebaseState } from "./rebase-state.js";
import { Rebase } from "./rebase.js";
import { Site } from "./site.js";
import { TodoEditor } from "./todo-edit.js";

/** Going on with a rebase that stopped, or giving it up. */

export type RebaseAction = "continue" | "skip" | "abort" | "quit" | "edit-todo" | "show-current-patch";

export async function resumeRebase(repo: Repository, action: RebaseAction): Promise<number> {
  const { ctx } = repo;
  const patches = new RebaseState(repo, "rebase-apply");
  const state = patches.exists ? patches : new RebaseState(repo);
  if (!state.exists) throw fatal("no rebase in progress");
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
    clearRebase(repo, state, false);
    return 0;
  }
  const { before, branch } = basics(repo, state);
  if (action === "abort") return abort(repo, state, before, branch);
  if (action === "continue") refuseUnresolved(repo);
  if (!merges) {
    if (action === "skip") dropConflicts(repo);
    return resumePatches(repo, state, action === "skip" ? "--skip" : "--resolved");
  }
  const r = new Rebase(repo, state, state.loadOptions());
  return action === "skip" ? r.skip() : r.proceed(false);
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
  const paths = [...new Set(site.ix.entries.filter((e) => e.stage > 0).map((e) => e.path))];
  if (!paths.length && !hasLocalChanges(repo, site.ix, site.wt).unstaged) return;
  for (const p of paths) repo.ctx.out(`${p}: needs merge\n`);
  repo.ctx.out("You must edit all merge conflicts and then\nmark them as resolved using git add\n");
  throw new ExitError(1);
}

function dropConflicts(repo: Repository): void {
  clearRerere(repo);
  const site = new Site(repo);
  const head = repo.head();
  if (head !== null) site.reset(repo.node(head).tree);
}

async function abort(repo: Repository, state: RebaseState, before: Oid, branch: BStr): Promise<number> {
  clearRerere(repo);
  const site = new Site(repo);
  if (!site.reset(repo.node(before).tree)) throw fatal(`could not move back to ${before}`);
  const action = `${reflogAction(repo, "rebase")} (abort): returning to ${branch.startsWith("refs/") ? branch : before}`;
  if (branch.startsWith("refs/")) {
    if (repo.refs.oid(branch) !== before) repo.refs.update(branch, before, undefined, { message: action });
    repo.refs.setSymref("HEAD", branch, { message: action });
  } else repo.refs.update("HEAD", before, undefined, { noDeref: true, message: action });
  for (const f of ["MERGE_HEAD", "MERGE_MODE", "MERGE_MSG", "AUTO_MERGE", "MERGE_LABELS"]) removeFile(repo.ctx.fs, repo.gitPath(f));
  await restoreAutostash(repo, state);
  clearRebase(repo, state);
  return 0;
}
