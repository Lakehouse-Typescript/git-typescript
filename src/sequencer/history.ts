import { messageOf } from "../commit/draft.js";
import { Index } from "../index/index.js";
import { mergeOptions } from "../merge/options.js";
import { mergeTrees } from "../merge/ort.js";
import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { revisions } from "../revision/parse.js";
import type { BStr } from "../util/bytes.js";
import { ExitError, GitError } from "../util/errors.js";
import { TempFile } from "../util/tempfile.js";
import { PatchOptions, selectPatches } from "../worktree/patch-select.js";
import { reportFailures, unpackTrees } from "../worktree/unpack.js";
import { WorkTree } from "../worktree/worktree.js";
import { HistoryError, replaceCommit, Rewrite, type RefMove, type RewriteOptions } from "./rewrite.js";
import { combineMessages, refuseBranchesInto, squashRange } from "./squash-range.js";

/** Changing commits that others are built on: `git history`. Branches follow, no hooks run. */

function commitToChange(repo: Repository, spec: BStr): Oid {
  const revs = revisions(repo);
  const found = revs.find(spec, { want: "committish" });
  const oid = found ? revs.commitOf(found.oid) : null;
  if (oid === null) throw new HistoryError(`commit cannot be found: ${spec}`);
  return oid;
}

const parentTree = (repo: Repository, oid: Oid): Oid => {
  const [parent] = repo.node(oid).parents;
  return parent === undefined ? repo.algo.emptyTree : repo.node(parent).tree;
};
const noParent = (spec: BStr): HistoryError => new HistoryError(`cannot drop root commit ${spec}: it has no parent to replay onto`);

/** Take a commit out of the history. */
export function dropCommit(repo: Repository, spec: BStr, o: RewriteOptions): void {
  const oid = commitToChange(repo, spec);
  const { parents } = repo.node(oid);
  if (!parents.length) throw noParent(spec);
  if (parents.length > 1) throw new HistoryError(`cannot drop merge commit: ${spec}`);
  const rewrite = new Rewrite(repo, oid, o);
  const moves = rewrite.replay(parents[0]!);
  const head = headMove(repo, moves);
  if (head && !checkout(repo, head, true)) throw new HistoryError("dropping this commit would overwrite local changes; aborting");
  rewrite.update(moves, `drop: dropping ${spec}`, "failed to update references");
  if (head && !o.dryRun && !checkout(repo, head, false)) throw new HistoryError(`could not update working tree to new commit ${head.to}`);
}

/** Where the commit goes that is checked out here. */
function headMove(repo: Repository, moves: readonly RefMove[]): RefMove | null {
  if (repo.workTree === null) return null;
  const branch = repo.headRef();
  return moves.find((m) => m.ref === "HEAD" || m.ref === branch) ?? null;
}

/** Bring the index and files from one commit to another. With `dryRun`, only find out whether that works. */
function checkout(repo: Repository, { from, to }: RefMove, dryRun: boolean): boolean {
  const go = (ix: Index): boolean => {
    const wt = new WorkTree(repo, () => ix);
    wt.refresh(ix);
    const r = unpackTrees(repo, ix, wt, { trees: [repo.node(from).tree, repo.node(to).tree], merge: true, update: true, dryRun, command: "checkout" });
    if (!r.ok) reportFailures(repo, r.failures, "checkout");
    return r.ok;
  };
  if (dryRun) return go(repo.readIndex());
  try {
    using lock = repo.lockIndex();
    const ix = repo.readIndex();
    if (!go(ix)) return false;
    ix.writeTo(lock);
    return true;
  } catch (e) {
    if (!(e instanceof GitError) || e.code !== "LOCKED") throw e;
    repo.ctx.error(e.message);
    return false;
  }
}

/** Add what is staged to a commit. */
export async function fixupCommit(repo: Repository, spec: BStr, o: RewriteOptions & { reedit: boolean }): Promise<void> {
  if (repo.workTree === null) throw new HistoryError("cannot run fixup in a bare repository");
  const oid = commitToChange(repo, spec);
  const head = repo.head();
  if (head === null) throw new HistoryError("cannot look up HEAD");
  const headTree = repo.node(head).tree;
  const ix = repo.readIndex();
  const staged = ix.writeTree();
  if (staged === headTree && !ix.rows.some((e) => e.intentToAdd)) throw new HistoryError("nothing to fixup: no staged changes");
  const { tree: before, parents } = repo.node(oid);
  const { clean, tree } = mergeTrees(repo, headTree, before, staged, mergeOptions(repo, { base: "", ours: "", theirs: "" }, true));
  if (!clean) throw new HistoryError("fixup would produce conflicts; aborting");
  const rewrite = new Rewrite(repo, oid, o);
  const start = parentTree(repo, oid);
  let to: Oid;
  if (tree === start && before !== start && o.empty === "abort") throw new HistoryError(`fixup makes commit ${spec} empty`);
  if (tree === start && before !== start && o.empty === "drop") {
    if (!parents.length) throw noParent(spec);
    to = parents[0]!;
  } else to = await replaceCommit(repo, { of: oid, tree, parents, message: messageOf(repo, oid), sign: o.sign, what: "fixed-up", ...(o.reedit ? { edit: { what: "fixup", since: before } } : {}) });
  rewrite.update(rewrite.replay(to), `fixup: updating ${spec}`);
}

/** Let the user change the message of a commit. */
export async function rewordCommit(repo: Repository, spec: BStr, o: RewriteOptions): Promise<void> {
  const oid = commitToChange(repo, spec);
  const rewrite = new Rewrite(repo, oid, o);
  const { tree, parents } = repo.node(oid);
  const to = await replaceCommit(repo, { of: oid, tree, parents, message: messageOf(repo, oid), sign: o.sign, what: "reworded", edit: { what: "reworded", since: parentTree(repo, oid) } });
  rewrite.update(rewrite.replay(to), `reword: updating ${spec}`);
}

/** Make two commits of one. The user picks the changes that come first. */
export async function splitCommit(repo: Repository, spec: BStr, paths: readonly BStr[], o: RewriteOptions): Promise<void> {
  const oid = commitToChange(repo, spec);
  const rewrite = new Rewrite(repo, oid, o);
  const { tree, parents } = repo.node(oid);
  if (parents.length > 1) throw new HistoryError("cannot split up merge commit");
  const start = parentTree(repo, oid);
  const chosen = await chooseChanges(repo, start, tree, paths);
  if (chosen === start) throw new HistoryError("split commit is empty");
  if (chosen === tree) throw new HistoryError("split commit tree matches original commit");
  const part = { of: oid, message: messageOf(repo, oid), sign: o.sign };
  const first = await replaceCommit(repo, { ...part, tree: chosen, parents, what: "first", edit: { what: "split-out", since: start } });
  const second = await replaceCommit(repo, { ...part, tree, parents: [first], what: "second", edit: { what: "split-out", since: chosen } });
  rewrite.update(rewrite.replay(second), `split: updating ${spec}`);
}

/** The tree `from` with those changes on the way to `to` that the user wants. */
async function chooseChanges(repo: Repository, from: Oid, to: Oid, paths: readonly BStr[]): Promise<Oid> {
  using file = TempFile.create(repo.ctx, "history-split-", "", repo.gitDir);
  Index.fromTree(repo, from, file.path).write();
  try {
    await selectPatches(repo, { verb: "Stage", where: "", tree: to, cached: true, toTree: true, change: "index", indexFile: file.path, apart: true }, paths, new PatchOptions());
  } catch (e) {
    throw e instanceof ExitError ? new ExitError(255) : e;
  }
  return repo.readIndex(file.path).writeTree();
}

/** Make one commit of several. */
export async function squashCommits(repo: Repository, args: readonly BStr[], o: RewriteOptions & { edit: boolean }): Promise<void> {
  const range = squashRange(repo, args);
  const [oldest, newest] = [range[0]!, range[range.length - 1]!];
  const message = combineMessages(repo, range, o.edit);
  if (o.refs === "branches") refuseBranchesInto(repo, range);
  const rewrite = new Rewrite(repo, newest, o);
  const to = await replaceCommit(repo, {
    of: oldest, tree: repo.node(newest).tree, parents: repo.node(oldest).parents, message, sign: o.sign, what: "squashed", ...(o.edit ? { edit: { what: "squash", since: parentTree(repo, oldest) } } : {}),
  });
  rewrite.update(rewrite.replay(to), `squash: updating ${args.join(" ")}`);
}
