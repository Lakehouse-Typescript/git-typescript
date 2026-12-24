import { runGit } from "../cli/nested.js";
import { diffFiles, diffTreeIndex } from "../diff/compare.js";
import { DiffOptions } from "../diff/options.js";
import type { Index } from "../index/index.js";
import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { revisions } from "../revision/parse.js";
import { storeStash } from "../stash/entry.js";
import { trimEndBytes, type BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { removeFile } from "../util/fsutil.js";
import { reportFailures, unpackTrees } from "../worktree/unpack.js";
import { WorkTree } from "../worktree/worktree.js";

/** Local changes put aside for the time an operation takes. */

/** Whether tracked files differ from the index, or the index from HEAD. Submodules do not count. */
export function hasLocalChanges(repo: Repository, ix: Index, wt: WorkTree): { unstaged: boolean; staged: boolean } {
  const o = new DiffOptions(repo);
  o.recursive = true;
  o.ignoreSubmodules = "all";
  const head = repo.head();
  return {
    unstaged: diffFiles(repo, ix, wt, o).length > 0,
    staged: diffTreeIndex(repo, head === null ? null : repo.node(head).tree, ix, null, o, { cached: true }).length > 0,
  };
}

function listUnmerged(repo: Repository, ix: Index): void {
  const paths = new Set(ix.rows.filter((e) => e.stage > 0).map((e) => e.path));
  for (const p of paths) repo.ctx.out(`${p}: needs merge\n`);
  if (paths.size) repo.ctx.stdout.flush();
}

/** Say which local changes keep us from doing `what`, if there are any. */
export function reportLocalChanges(repo: Repository, ix: Index, wt: WorkTree, what: string): boolean {
  const { staged, unstaged } = hasLocalChanges(repo, ix, wt);
  listUnmerged(repo, ix);
  if (unstaged) repo.ctx.error(`${what}: You have unstaged changes.`, "WOULD_OVERWRITE");
  if (staged) repo.ctx.error(unstaged ? "additionally, your index contains uncommitted changes." : `${what}: Your index contains uncommitted changes.`, "WOULD_OVERWRITE");
  return staged || unstaged;
}

/** Put local changes into a stash commit, which `keep` may write down, and clean up. Null when there are none. */
export async function createAutostash(repo: Repository, keep?: (oid: Oid) => void): Promise<Oid | null> {
  const { ctx } = repo;
  const lock = repo.lockIndex();
  const ix = repo.readIndex();
  const wt = new WorkTree(repo, () => ix);
  wt.refresh(ix);
  listUnmerged(repo, ix);
  const { staged, unstaged } = hasLocalChanges(repo, ix, wt);
  if (ix.changed || ix.cacheChanged) ix.writeTo(lock);
  else lock.rollback();
  if (!staged && !unstaged) return null;
  const r = await runGit(ctx, ["stash", "create", "autostash"], { cwd: repo.workTree ?? ctx.cwd });
  const oid = trimEndBytes(r.stdout);
  if (r.status !== 0 || oid === "") throw fatal("Cannot autostash");
  ctx.out(`Created autostash: ${revisions(repo).abbrev(oid)}\n`);
  ctx.stdout.flush();
  keep?.(oid);
  resetHard(repo, "could not reset --hard");
  return oid;
}

/** Make index and files what HEAD has. */
export function resetHard(repo: Repository, complaint = "could not discard worktree changes"): void {
  const head = repo.head();
  const lock = repo.lockIndex();
  try {
    const ix = repo.readIndex();
    const wt = new WorkTree(repo, () => ix);
    const r = unpackTrees(repo, ix, wt, { trees: [head === null ? null : repo.node(head).tree], merge: true, update: true, reset: "tracked", command: "reset" });
    if (!r.ok) {
      reportFailures(repo, r.failures, "reset");
      throw fatal(complaint);
    }
    ix.clearUndo();
    ix.writeTo(lock);
  } finally {
    lock.rollback();
  }
}

const KEPT = 'Autostash exists; creating a new stash entry.\nYour changes are safe in the stash.\nYou can run "git stash pop" or "git stash drop" at any time.\n';
const CONFLICTS = `Your local changes are stashed, however applying them
resulted in conflicts.  You can either resolve the conflicts
and then discard the stash with "git stash drop", or, if you
do not want to resolve them now, run "git reset --hard" and
apply the local changes later by running "git stash pop".
`;

/** How bringing changes back went: "kept" and "broken" ones are on the list of stashes now, because of conflicts or a failure. */
export type AutostashEnd = "applied" | "kept" | "broken" | "lost";

export interface AutostashRequest {
  /** Do not apply it now. */
  keep?: boolean;
  /** Names of our side, their side and the base in conflicts. */
  labels?: readonly [BStr, BStr, BStr];
  conflictStyle?: BStr;
  /** Remove the traces of the merge (true). */
  tidy?: boolean;
  /** What it is called on the list. */
  message?: BStr;
}

/** Bring stashed changes back, or keep them as a stash entry when they do not fit or are not wanted now. */
export async function applyAutostash(repo: Repository, oid: Oid, o: AutostashRequest = {}): Promise<AutostashEnd> {
  const { ctx } = repo;
  ctx.stdout.flush();
  const style = o.conflictStyle === undefined ? [] : ["-c", `merge.conflictstyle=${o.conflictStyle}`];
  const run = async (args: BStr[]): Promise<number> => (await runGit(ctx, [...style, "stash", ...args], { cwd: repo.workTree ?? ctx.cwd, stdout: "ignore", stderr: "ignore" })).status;
  let broken = false;
  if (!o.keep) {
    const labels = o.labels ? [`--label-ours=${o.labels[0]}`, `--label-theirs=${o.labels[1]}`, `--label-base=${o.labels[2]}`] : [];
    const applied = await run(["apply", ...labels, oid]);
    if (o.tidy !== false) {
      repo.refs.setNote("AUTO_MERGE", null);
      removeFile(ctx.fs, repo.gitPath("MERGE_LABELS"));
    }
    broken = applied > 1;
    if (applied === 0) {
      ctx.err("Applied autostash.\n");
      return "applied";
    }
  }
  if ((await run(["store", "-m", o.message ?? "autostash", "-q", oid])) !== 0) {
    ctx.error(`cannot store ${oid}`);
    return "lost";
  }
  if (broken) ctx.error("could not apply autostash; your changes are safe in the stash");
  else ctx.err(o.keep ? KEPT : CONFLICTS);
  return broken ? "broken" : "kept";
}

const REF = "MERGE_AUTOSTASH";

/** The stash that belongs to the merge in progress. */
export const mergeAutostash = {
  async create(repo: Repository): Promise<void> {
    await createAutostash(repo, (oid) => this.keep(repo, oid));
  },
  exists: (repo: Repository): boolean => repo.refs.oid(REF) !== null,
  keep: (repo: Repository, oid: Oid): void => repo.refs.update(REF, oid, undefined, { noDeref: true }),
  /** Forget it, for the caller to look after. */
  take(repo: Repository): Oid | null {
    const oid = repo.refs.oid(REF);
    if (oid !== null) repo.refs.delete(REF, oid, { noDeref: true, skipLog: true });
    return oid;
  },
  apply: applyAutostash,
  /** Put it on the list of stashes, because HEAD moves on without the merge. */
  setAside(repo: Repository): void {
    const oid = this.take(repo);
    if (oid === null) return;
    storeStash(repo, oid, "autostash");
    repo.ctx.stdout.flush();
    repo.ctx.err(KEPT);
  },
  /** Apply or store it, and forget it. */
  async finish(repo: Repository, o: AutostashRequest = {}): Promise<void> {
    const oid = this.take(repo);
    if (oid !== null) await applyAutostash(repo, oid, o);
  },
};
