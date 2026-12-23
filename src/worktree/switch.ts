import { clearOperationState } from "../commit/create.js";
import { CONFLICTS, mergeAutostash, resetHard } from "../merge/autostash.js";
import { describeTracking } from "../commit/tracking.js";
import { diffTreeIndex } from "../diff/compare.js";
import { DiffOptions, submoduleIgnore } from "../diff/options.js";
import { prepareDiff, runDiff } from "../diff/run.js";
import type { Index } from "../index/index.js";
import { clearRerere } from "../merge/rerere.js";
import type { Oid } from "../objects/hash.js";
import { createBranch, type CreateBranchOptions } from "../refs/branch.js";
import { shortBranch } from "../refs/tracking.js";
import type { Repository } from "../repository.js";
import { walkCommits } from "../revision/graph.js";
import { revisions } from "../revision/parse.js";
import { formatCommit } from "../revision/pretty.js";
import { applyStash, type ApplyRequest } from "../stash/apply.js";
import { openStash, storeStash } from "../stash/entry.js";
import { Saver } from "../stash/save.js";
import { adviceOn } from "../util/advice.js";
import type { BStr } from "../util/bytes.js";
import { ExitError, fatal, GitError } from "../util/errors.js";
import { exists, readText, writeText } from "../util/fsutil.js";
import type { SmudgeMeta } from "./convert.js";
import { reportFailures, unpackTrees, type UnpackOptions } from "./unpack.js";
import { WorkTree } from "./worktree.js";

/** Moving the files, the index and HEAD to another commit. */

export interface Destination {
  /** What the user called it, for messages and the reflog. */
  name: BStr;
  /** Null for a branch without commits. */
  commit: Oid | null;
  /** Short name of the branch to be on; null detaches HEAD. */
  branch: BStr | null;
  /** Make (or reset) the branch first. */
  create?: CreateBranchOptions & { start: BStr };
  /** The branch gets no commit; only HEAD names it. Files come from `commit` all the same. */
  orphan?: { createReflog?: boolean };
  /** For the reflog, instead of "moving from ... to ...". */
  note?: BStr;
}
export interface SwitchOptions {
  quiet?: boolean;
  /** Throw local changes away. */
  force?: boolean;
  /** Take local changes along, with conflicts if need be. */
  merge?: boolean;
  style?: ApplyRequest["style"] | null;
  /** Do not overwrite ignored files. */
  keepIgnored?: boolean;
  /** Leave files and index as they are. */
  headOnly?: boolean;
  /** Stay on the branch, or detached: only look at the files again. */
  stay?: boolean;
  /** Explain what a detached HEAD is. */
  explain?: boolean;
  /** Move submodules too. */
  recurse?: boolean;
  /** Where the files come from, for filters that ask. */
  origin?: SmudgeMeta;
  /** Show how the update of the files goes. */
  progress?: boolean;
}

/** "abbrev subject", as after "HEAD is now at". */
export function commitLine(repo: Repository, oid: Oid): BStr {
  return `${revisions(repo).abbrev(oid)} ${formatCommit(repo, oid, { kind: "user", text: "%s" })}`;
}

export function detachedAdvice(name: BStr): BStr {
  return `Note: switching to '${name}'.

You are in 'detached HEAD' state. You can look around, make experimental
changes and commit them, and you can discard any commits you make in this
state without impacting any branches by switching back to a branch.

If you want to create a new branch to retain commits you create, you may
do so (now or later) by using -c with the switch command. Example:

  git switch -c <new-branch-name>

Or undo this operation with:

  git switch -

Turn off this advice by setting config variable advice.detachedHead to false

`;
}

/** Leads to the local changes while they are in no other place. */
const SAVED = "CHECKOUT_AUTOSTASH_HEAD";

/**
 * Bring index and files to `to`, keeping local changes unless forced. "refused", with nothing changed, when something is in the way;
 * with `merge` that is "changes", without a message, as it may well be local changes.
 */
export function moveFiles(repo: Repository, from: Oid | null, to: Oid | null, o: Pick<SwitchOptions, "quiet" | "force" | "merge" | "keepIgnored" | "recurse" | "origin" | "progress">): "done" | "refused" | "changes" | "failed" {
  const lock = repo.lockIndex();
  try {
    const ix = repo.readIndex();
    const wt = new WorkTree(repo, () => ix);
    wt.recurse = o.recurse ?? false;
    const tree = (oid: Oid | null): Oid | null => (oid === null ? null : repo.node(oid).tree);
    const how: Partial<UnpackOptions> = o.force ? { trees: [tree(to)], reset: "untracked" } : { trees: [tree(from), tree(to)], keepIgnored: o.keepIgnored };
    if (!o.force) {
      wt.refresh(ix);
      if (reportUnmerged(repo, ix)) return "refused";
    }
    const r = unpackTrees(repo, ix, wt, { trees: [], ...how, merge: true, update: true, command: "checkout", stopEarly: o.force, origin: o.origin, progress: o.progress });
    if (!r.ok) {
      if (o.merge && r.failures.length) return "changes";
      reportFailures(repo, r.failures, o.force ? null : "checkout");
      if (r.failures.length) {
        if (o.force) throw new ExitError(128);
        return "refused";
      }
      if (from !== to) reportMissing(repo, ix);
    }
    ix.clearUndo();
    ix.writeTo(lock);
    if (!o.force && !o.quiet && to !== null) showLocalChanges(repo, ix, wt, tree(to));
    return r.ok ? "done" : "failed";
  } finally {
    lock.rollback();
  }
}

/** Name the first object that the index needs and nobody has. */
function reportMissing(repo: Repository, ix: Index): void {
  ix.cacheTree = null;
  try {
    ix.writeTree({ dryRun: true });
  } catch (e) {
    if (!(e instanceof GitError) || e.code !== "OBJECT_NOT_FOUND") throw e;
    repo.ctx.error(e.message);
  }
}

/** Complain about unmerged paths; whether there are any. */
export function reportUnmerged(repo: Repository, ix: Index): boolean {
  if (!ix.unmerged()) return false;
  const paths = new Set(ix.rows.filter((e) => e.stage !== 0).map((e) => e.path));
  repo.ctx.out([...paths].map((p) => `${p}: needs merge\n`).join(""));
  repo.ctx.error("you need to resolve your current index first");
  return true;
}

/** List tracked files that differ from a commit, by name. */
function showLocalChanges(repo: Repository, ix: Index, wt: WorkTree, tree: Oid | null): void {
  const o = new DiffOptions(repo);
  o.recursive = true;
  o.formats.add("name-status");
  const ignore = repo.config.get("diff.ignoresubmodules");
  o.submoduleDefault = ignore === null ? "none" : submoduleIgnore(ignore, "diff.ignoresubmodules");
  const cx = prepareDiff(repo, o, []);
  runDiff(diffTreeIndex(repo, tree, ix, wt, o), o, cx);
}

/** One change of what is checked out. */
class Switch {
  private readonly oldRef: BStr | null;
  private readonly old: Oid | null;
  /** How it went when local changes were merged back in. */
  private stashed: "applied" | "kept" | "lost" | null = null;

  constructor(
    private readonly repo: Repository,
    private readonly to: Destination,
    private readonly o: SwitchOptions,
  ) {
    this.oldRef = repo.headRef();
    const head = repo.head();
    this.old = head === repo.algo.nullOid ? null : head;
  }

  async run(): Promise<number> {
    const { repo, to, o, old } = this;
    let moved = o.headOnly ? "done" : moveFiles(repo, old, to.commit, o);
    if (moved === "changes") moved = await this.moveAround();
    if (moved === "refused") return 1;
    if (!o.quiet && this.oldRef === null && old !== null && to.commit !== null && old !== to.commit) this.leave(old, to.commit);
    const labels = this.stashed === "kept" ? readText(repo.ctx.fs, repo.gitPath("MERGE_LABELS")) : null;
    this.moveHead();
    if (labels !== null) writeText(repo.ctx.fs, repo.gitPath("MERGE_LABELS"), labels);
    if (this.stashed && !o.quiet) {
      const ix = repo.readIndex();
      repo.ctx.out("The following paths have local changes:\n");
      showLocalChanges(repo, ix, new WorkTree(repo, () => ix), to.commit === null ? null : repo.node(to.commit).tree);
    }
    const { nullOid } = repo.algo;
    if (old === null && to.commit === null) return 0;
    const hook = repo.hook("post-checkout", [old ?? nullOid, to.commit ?? nullOid, "1"]);
    return hook || (moved === "failed" && o.force) ? 1 : 0;
  }

  /** Local changes are in the way: take them off, move, and merge them back in. */
  private async moveAround(): Promise<ReturnType<typeof moveFiles>> {
    const { repo, to, o, old } = this;
    const { ctx } = repo;
    const name = to.create?.start ?? to.name;
    const message = `autostash while switching to '${name}'`;
    let saved;
    try {
      saved = await new Saver(repo, { message }).create();
    } catch (e) {
      throw e instanceof ExitError ? fatal("Cannot autostash") : e;
    }
    if (!saved) return moveFiles(repo, old, to.commit, { ...o, merge: false });
    repo.refs.update(SAVED, saved.oid, undefined, { noDeref: true });
    resetHard(repo, "could not reset --hard");
    const moved = moveFiles(repo, old, to.commit, { ...o, merge: false, quiet: true });
    const from = this.oldRef === null ? revisions(repo).abbrev(old!) : shortBranch(this.oldRef);
    const { outcome } = applyStash(repo, openStash(repo, saved.oid)!, { quiet: true, style: o.style ?? undefined, labels: { ours: name, theirs: "local", base: from } });
    this.stashed = outcome === "applied" ? "applied" : this.keep(saved.oid, message) ? "kept" : "lost";
    if (this.stashed === "applied") ctx.err("Applied autostash.\n");
    if (this.stashed === "kept") ctx.err(CONFLICTS);
    repo.refs.delete(SAVED, undefined, { noDeref: true, skipLog: true });
    return moved;
  }
  private keep(oid: Oid, message: BStr): boolean {
    try {
      storeStash(this.repo, oid, message);
      return true;
    } catch (e) {
      if (!(e instanceof GitError)) throw e;
      this.repo.ctx.error(`cannot store ${oid}`);
      return false;
    }
  }

  /** A commit as HEAD's old or new place; the dots are there for old scripts. */
  private place(oid: Oid): BStr {
    const { repo } = this;
    const line = commitLine(repo, oid);
    return repo.ctx.envBool("GIT_PRINT_SHA1_ELLIPSIS", false) ? line.replace(" ", "... ") : line;
  }

  private moveHead(): void {
    const { repo, to, o } = this;
    const { ctx, refs } = repo;
    const say = (text: BStr): void => {
      if (!o.quiet) ctx.err(text + "\n");
    };
    if (this.stashed === "kept") say("");
    const existed = to.branch !== null && refs.oid(`refs/heads/${to.branch}`) !== null;
    // An upstream that is only being set up was told of already.
    const told = to.create !== undefined && repo.config.get(`branch.${to.branch}.merge`) === null;
    if (to.create && to.branch !== null) createBranch(repo, to.branch, to.create.start, { ...to.create, inUse: true, lenient: true });
    const was = this.oldRef === null ? (this.old ?? "(invalid)") : shortBranch(this.oldRef);
    const message = ctx.env["GIT_REFLOG_ACTION"] || (to.note ?? `checkout: moving from ${was} to ${to.branch ?? to.name}`);
    if (o.stay) {
      // HEAD is fine already.
    } else if (to.branch === null) {
      if (this.oldRef !== null || to.commit !== this.old || to.name !== "HEAD") refs.update("HEAD", to.commit!, undefined, { noDeref: true, message });
      if (o.explain && this.oldRef !== null && adviceOn(ctx, repo.config, "detachedHead")) say(detachedAdvice(to.name).slice(0, -1));
      say(`HEAD is now at ${this.place(to.commit!)}`);
    } else {
      const ref = `refs/heads/${to.branch}`;
      if (to.orphan?.createReflog) refs.editReflog(ref, () => ({ entries: [] }));
      refs.setSymref("HEAD", ref, { message });
      const fresh = to.orphan !== undefined || !existed;
      if (this.oldRef === ref && to.commit !== null) say(to.create?.force ? `Reset branch '${to.branch}'` : `Already on '${to.branch}'`);
      else if (fresh) say(`Switched to a new branch '${to.branch}'`);
      else say(`Switched to ${to.create ? "and reset " : ""}branch '${to.branch}'`);
    }
    this.endOperations();
    const branch = o.stay ? (this.oldRef === null ? null : shortBranch(this.oldRef)) : to.branch;
    if (!o.quiet && branch !== null && !to.orphan && !told) ctx.out(describeTracking(repo, branch));
  }

  /** Whatever was under way ends when HEAD goes elsewhere. */
  private endOperations(): void {
    const { repo, o } = this;
    for (const [ref, what] of [["CHERRY_PICK_HEAD", "cherry picking"], ["REVERT_HEAD", "revert"]] as const) {
      if (!o.quiet && repo.refs.readRaw(ref)) repo.ctx.warning(`cancelling a ${what} in progress`);
    }
    clearOperationState(repo);
    mergeAutostash.setAside(repo);
    if (exists(repo.ctx.fs, repo.gitPath("MERGE_RR"))) clearRerere(repo);
  }

  /** Before a detached HEAD moves: say which commits no ref will lead to, or where it was. */
  private leave(old: Oid, next: Oid): void {
    const { repo } = this;
    const { ctx } = repo;
    const keep = repo.refs.list().flatMap((r) => (r.oid && repo.peelTo(r.oid, "commit")) || []);
    const lost: Oid[] = [];
    let count = 0;
    for (const c of walkCommits(repo, { include: [old], exclude: [...keep, next] })) if (++count <= 4) lost.push(c.oid);
    if (count === 0) {
      ctx.err(`Previous HEAD position was ${this.place(old)}\n`);
      return;
    }
    const lines = lost.map((c) => `  ${commitLine(repo, c)}\n`).join("");
    const more = count > lost.length ? ` ... and ${count - lost.length} more.\n` : "";
    ctx.err(`Warning: you are leaving ${count} ${count === 1 ? "commit" : "commits"} behind, not connected to\nany of your branches:\n\n${lines}${more}\n`);
    if (!adviceOn(ctx, repo.config, "detachedHead")) return;
    ctx.err(`If you want to keep ${count === 1 ? "it" : "them"} by creating a new branch, this may be a good time\nto do so with:\n\n git branch <new-branch-name> ${revisions(repo).abbrev(old)}\n\n`);
  }
}

/** Go to another branch or commit. Returns the exit status. */
export function switchTo(repo: Repository, to: Destination, o: SwitchOptions = {}): Promise<number> {
  return new Switch(repo, to, o).run();
}
