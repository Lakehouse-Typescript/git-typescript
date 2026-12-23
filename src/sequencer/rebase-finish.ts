import { postRewrite } from "../commit/create.js";
import { autoMaintenance } from "../commit/maintenance.js";
import { applyAutostash } from "../merge/autostash.js";
import { printStat } from "../merge/stat.js";
import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { GitError } from "../util/errors.js";
import type { RebaseState } from "./rebase-state.js";
import type { Rebase } from "./rebase.js";
import { readRefs } from "./todo-edit.js";

/** What happens when the list is done, or given up. */

/** Move the branch to the new commits and clean up. */
export async function finishRebase(r: Rebase): Promise<number> {
  const { repo, state, o } = r;
  const { ctx } = repo;
  const now = r.head();
  const before = state.line("orig-head");
  const branch = state.line("head-name") ?? "";
  if (!moveBranch(repo, state, r.reflog("finish"), true)) return 1;
  if (o.verbose && before !== null) printStat(repo, before, now, { plain: true, brief: true });
  r.flushRewritten();
  const pairs = (state.read("rewritten-list") ?? "").split("\n").filter((l) => l !== "");
  postRewrite(repo, "rebase", pairs.map((l) => l.split(" ") as [Oid, Oid]));
  await restoreAutostash(repo, state);
  if (!o.quiet) ctx.err(`${ctx.stderr.isTTY ? "\r\x1b[K" : ""}Successfully rebased and updated ${branch}.\n`);
  const ok = moveBranches(r);
  clearRebase(repo, state);
  await autoMaintenance(repo, o.quiet);
  return ok ? 0 : 1;
}

/** Let the branch point to the new commits and go back to it. `careful`: not when somebody else has moved it. */
export function moveBranch(repo: Repository, state: RebaseState, action: BStr, careful: boolean): boolean {
  const branch = state.line("head-name") ?? "";
  const before = careful ? state.line("orig-head") : null;
  const now = repo.head();
  if (!branch.startsWith("refs/") || now === null) return true;
  const attempt = (f: () => void, lead: BStr, what: BStr): boolean => {
    try {
      f();
      return true;
    } catch (e) {
      if (!(e instanceof GitError)) throw e;
      repo.ctx.error(lead + e.message);
      if (careful) repo.ctx.error(`could not update ${what}`);
      return false;
    }
  };
  return attempt(() => repo.refs.update(branch, now, before ?? undefined, { message: `${action}: ${branch} onto ${state.line("onto")}` }), `update_ref failed for ref '${branch}': `, branch)
    && attempt(() => repo.refs.setSymref("HEAD", branch, { message: `${action}: returning to ${branch}` }), "", `HEAD to ${branch}`);
}

/** Give local changes back that were put aside at the start. */
export async function restoreAutostash(repo: Repository, state: RebaseState, keep = false): Promise<void> {
  const oid = state.line("autostash");
  if (oid === null) return;
  await applyAutostash(repo, oid, { keep, tidy: false });
  state.remove("autostash");
}

/** Update the other branches that point to rebased commits. */
function moveBranches({ repo, state, o, action }: Rebase): boolean {
  const good: BStr[] = [];
  const bad: BStr[] = [];
  for (const { name: ref, old, now } of readRefs(state)) {
    if (now === repo.algo.nullOid) continue;
    try {
      repo.refs.update(ref, now, old, { message: `${action} (finish): ${ref} onto ${state.line("onto")}` });
      good.push(ref);
    } catch (e) {
      if (!(e instanceof GitError)) throw e;
      repo.ctx.error(`update_ref failed for ref '${ref}': ${e.message}`);
      bad.push(ref);
    }
  }
  if (!o.quiet && (good.length || bad.length)) {
    repo.ctx.err(`Updated the following refs with --update-refs:\n${good.map((r) => `\t${r}\n`).join("")}`);
    if (bad.length) repo.ctx.err(`Failed to update the following refs with --update-refs:\n${bad.map((r) => `\t${r}\n`).join("")}`);
  }
  return bad.length === 0;
}

/** Remove everything a rebase keeps for itself; with `all` also what points to the commit it was working on. */
export function clearRebase(repo: Repository, state: RebaseState, all = true): void {
  for (const ref of (state.read("refs-to-delete") ?? "").split("\n")) if (ref !== "" && repo.refs.readRaw(ref)) repo.refs.delete(ref, undefined, { noDeref: true });
  if (all) for (const ref of ["REBASE_HEAD", "CHERRY_PICK_HEAD"]) if (repo.refs.readRaw(ref)) repo.refs.delete(ref, undefined, { noDeref: true, skipLog: true });
  state.clear();
}
