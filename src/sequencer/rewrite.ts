import { createCommit, keptHeaders } from "../commit/create.js";
import { EditorError, runEditor } from "../commit/editor.js";
import { cleanupMessage, commentLines, commentPrefix } from "../commit/message.js";
import { SigningError } from "../commit/signature.js";
import { diffTrees } from "../diff/compare.js";
import { DiffOptions } from "../diff/options.js";
import { mergeOptions } from "../merge/options.js";
import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { isAncestor } from "../revision/graph.js";
import { RevisionQuery } from "../revision/rev-list.js";
import type { BStr } from "../util/bytes.js";
import { ExitError, GitError } from "../util/errors.js";
import { readText, writeText } from "../util/fsutil.js";
import { quotePath } from "../util/quote.js";
import { repoState } from "../worktree/status.js";
import { stateBlocks } from "../worktree/status-state.js";
import { Replay, type WhenEmpty } from "./replay.js";

/** Replacing one commit in the history together with everything that builds on it. */

export class HistoryError extends GitError {
  constructor(message: string, advice: string | null = null) {
    super("ABORTED", message, { exitCode: 255, advice });
  }
}

export interface RewriteOptions {
  /** Move all local branches, or only what is checked out. */
  refs: "branches" | "head";
  /** Only print where refs would go. */
  dryRun: boolean;
  /** Key for signatures; false for none. */
  sign: BStr | false;
  empty: WhenEmpty;
}

export interface RefMove {
  ref: BStr;
  from: Oid;
  to: Oid;
}

/** The commits on top of one that is about to be replaced, and the refs that follow it. */
export class Rewrite {
  private readonly above: Oid[];
  /** Refs that move, by the commit they point to, in the order they are updated. */
  private readonly at = new Map<Oid, BStr[]>();

  constructor(
    private readonly repo: Repository,
    /** The commit that goes away, the newest one if there are several. */
    private readonly target: Oid,
    private readonly o: RewriteOptions,
  ) {
    const headRef = repo.headRef();
    const args: BStr[] = [];
    if (o.refs === "head") {
      const head = repo.head();
      if (head === null) throw new HistoryError("cannot look up HEAD");
      if (!isAncestor(repo, target, head)) throw new HistoryError("rewritten commit must be an ancestor of HEAD when using --update-refs=head");
      this.at.set(head, [head === target ? "HEAD" : (headRef ?? "HEAD")]);
    } else {
      args.push("--branches");
      for (const r of repo.refs.list("refs/heads/")) if (r.symref === undefined && r.oid !== null) this.note(r.oid, r.name);
      const head = repo.head();
      if (headRef === null && head !== null) this.note(head, "HEAD");
    }
    args.push("HEAD", `^${target}`, `--ancestry-path=${target}`, "--topo-order", "--reverse");
    this.above = [...RevisionQuery.parse(repo, args).walk()].map((c) => c.oid);
    if (this.above.some((oid) => repo.node(oid).parents.length > 1)) throw new HistoryError("replaying merge commits is not supported yet!");
  }

  private note(oid: Oid, ref: BStr): void {
    const refs = this.at.get(oid);
    if (refs) refs.unshift(ref);
    else this.at.set(oid, [ref]);
  }

  /** Put everything on top of `to` instead. The result says where the refs have to go. */
  replay(to: Oid): RefMove[] {
    const { repo, o } = this;
    mergeOptions(repo, { base: "", ours: "", theirs: "" });
    const run = new Replay(repo, to, { empty: o.empty, sign: o.sign });
    const moves: RefMove[] = [];
    const move = (from: Oid, at: Oid): void => void moves.push(...(this.at.get(from) ?? []).map((ref) => ({ ref, from, to: at })));
    for (const oid of this.above) {
      let outcome;
      try {
        outcome = run.add(oid);
      } catch (e) {
        if (!(e instanceof SigningError)) throw e;
        repo.ctx.error(e.message);
        throw new HistoryError("failed replaying descendants");
      }
      if (outcome === "empty") repo.ctx.error(`commit ${oid} became empty after replay`);
      if (outcome !== "done") throw new HistoryError("failed replaying descendants");
      move(oid, run.made.get(oid)!);
    }
    move(this.target, to);
    return moves;
  }

  /** Move the refs, or say how. */
  update(moves: readonly RefMove[], message: BStr, failure = "failed replaying descendants"): void {
    const { repo } = this;
    if (this.o.dryRun) {
      for (const m of moves) repo.ctx.out(`update ${m.ref} ${m.to} ${m.from}\n`);
      return;
    }
    try {
      const t = repo.refs.transaction();
      for (const m of moves) t.update(m.ref, m.to, m.from, { message });
      t.commit();
    } catch (e) {
      if (!(e instanceof GitError)) throw e;
      repo.ctx.error(`failed to commit ref transaction: ${e.message}`);
      throw new HistoryError(failure);
    }
  }
}

/** What a new commit takes the place of, and what is different about it. */
export interface Replacement {
  /** Author and further headers come from this one. */
  of: Oid;
  tree: Oid;
  parents: readonly Oid[];
  message: BStr;
  sign: BStr | false;
  /** The commit in messages about failures. */
  what: string;
  /** Let the user edit the message, and tell them which files are different from the tree `since`. */
  edit?: { what: string; since: Oid };
}

/** Make a commit in place of another one. */
export async function replaceCommit(repo: Repository, r: Replacement): Promise<Oid> {
  const failed = new HistoryError(`failed writing ${r.what} commit`);
  let { message } = r;
  if (r.edit !== undefined) {
    const edited = await editMessage(repo, message, r.edit.what, changedPaths(repo, r.edit.since, r.tree));
    if (edited === null) throw failed;
    message = edited;
  }
  const old = repo.commit(r.of);
  try {
    return createCommit(repo, { tree: r.tree, parents: r.parents, message, author: old.author, extra: keptHeaders(old), sign: r.sign });
  } catch (e) {
    if (!(e instanceof SigningError) && !(e instanceof ExitError)) throw e;
    throw failed;
  }
}

async function editMessage(repo: Repository, message: BStr, what: string, changes: BStr): Promise<BStr | null> {
  const { ctx } = repo;
  const prefix = commentPrefix(repo);
  const view = { state: repoState(repo), result: { unmerged: new Map(), unstaged: [], sparse: null }, amend: true };
  const state = stateBlocks(repo, view).map((b) => `${b.lines.map((l) => (l.hint ? "" : `${l.text}\n`)).join("")}\n`).join("");
  const notes = `Please enter the commit message for the ${what} changes. Lines starting\nwith '${prefix}' will be ignored, and an empty message aborts the commit.\n${state}${changes}`;
  const file = repo.gitPath("COMMIT_EDITMSG");
  writeText(ctx.fs, file, `${message}\n${commentLines(notes, prefix)}`);
  try {
    await runEditor(repo, file);
  } catch (e) {
    if (!(e instanceof EditorError)) throw e;
    ctx.error(e.message);
    ctx.err("Aborting commit as launching the editor failed.\n");
    return null;
  }
  const edited = cleanupMessage(readText(ctx.fs, file) ?? "", "strip", prefix);
  if (edited !== "") return edited;
  ctx.err("Aborting commit due to empty commit message.\n");
  return null;
}

const LABELS: Record<string, string> = { A: "new file:", D: "deleted:", M: "modified:", T: "typechange:" };

function changedPaths(repo: Repository, from: Oid, to: Oid): BStr {
  const o = new DiffOptions(repo);
  o.recursive = true;
  const pairs = diffTrees(repo, from, to, o);
  if (!pairs.length) return "";
  const high = repo.config.bool("core.quotepath", true);
  const lines = pairs.map((p) => `\t${LABELS[p.status]!.padEnd(12)}${quotePath(p.two.mode ? p.two.path : p.one.path, high)}\n`);
  return `Changes to be committed:\n${lines.join("")}\n`;
}
