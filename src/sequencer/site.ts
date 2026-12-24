import type { Index } from "../index/index.js";
import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { runGit } from "../cli/nested.js";
import { applyTreeMerge, printMergeMessages } from "../merge/apply.js";
import { MergeFailure } from "../merge/driver.js";
import { mergeOptions, strategyOption } from "../merge/options.js";
import { mergeTrees, type TreeMergeResult } from "../merge/ort.js";
import type { BStr } from "../util/bytes.js";
import { writeText } from "../util/fsutil.js";
import type { SmudgeMeta } from "../worktree/convert.js";
import { reportFailures, unpackTrees } from "../worktree/unpack.js";
import { WorkTree } from "../worktree/worktree.js";

/** The difference between two trees, to be made to the current state as well. */
export interface Change {
  base: Oid;
  theirs: Oid;
  labels: { base: BStr; ours: BStr; theirs: BStr };
  /** The same as commits, for strategies that are programs. The empty tree stands for the parent of a root commit. */
  commits: { base: Oid; theirs: Oid };
}

/** "refused": nothing changed, the reason was printed. "failed": the program of a strategy gave up. */
export type Outcome = "clean" | "conflict" | "refused" | "failed";

export interface MergeStyle {
  strategy: BStr | null;
  strategyOptions: readonly BStr[];
  /** Print only what conflicts have to say. */
  quiet?: boolean;
}

export const usesTrees = (strategy: BStr | null): boolean => strategy === null || strategy === "ort" || strategy === "recursive";

/** Index and files while commits are applied to them one after the other. */
export class Site {
  private held: { ix: Index; wt: WorkTree } | null = null;
  constructor(readonly repo: Repository) {}

  private hold(): { ix: Index; wt: WorkTree } {
    if (!this.held) {
      const ix = this.repo.readIndex();
      this.held = { ix, wt: new WorkTree(this.repo, () => ix) };
    }
    return this.held;
  }
  get ix(): Index {
    return this.hold().ix;
  }
  get wt(): WorkTree {
    return this.hold().wt;
  }
  /** Something else may have changed the index: read it again next time. */
  forget(): void {
    this.held = null;
  }

  /** Bring the stat data of the index up to date, and `save` it when it can be written. */
  refresh(save = true): void {
    const { ix, wt } = this.hold();
    wt.refresh(ix);
    if (save) ix.tryWrite();
  }

  /** Change index and files together. Nothing is written when `f` says no. */
  edit(f: (ix: Index, wt: WorkTree) => boolean): boolean {
    const lock = this.repo.lockIndex();
    let done = false;
    try {
      this.forget();
      const { ix, wt } = this.hold();
      done = f(ix, wt);
      if (done) ix.writeTo(lock);
      return done;
    } finally {
      lock.rollback();
      if (!done) this.forget();
    }
  }

  /** Move from one tree to another, keeping local changes that are not in the way of `command`. */
  move(from: Oid, to: Oid, command: string, origin?: SmudgeMeta): boolean {
    const { repo } = this;
    return this.edit((ix, wt) => {
      wt.refresh(ix);
      const u = unpackTrees(repo, ix, wt, { trees: [from, to], merge: true, update: true, command, ...(origin ? { origin } : {}) });
      if (!u.ok) reportFailures(repo, u.failures, command);
      else ix.clearUndo();
      return u.ok;
    });
  }

  /** Make index and files what a tree has, whatever is in them. Only untracked files are left alone. */
  reset(tree: Oid): boolean {
    const { repo } = this;
    return this.edit((ix, wt) => {
      const u = unpackTrees(repo, ix, wt, { trees: [tree], merge: true, update: true, reset: "tracked", command: "reset" });
      if (!u.ok) reportFailures(repo, u.failures, "reset");
      else ix.clearUndo();
      return u.ok;
    });
  }

  /** Make a change to the state that `head`, a tree, describes. */
  async apply(head: Oid, c: Change, style: MergeStyle): Promise<Outcome> {
    return usesTrees(style.strategy) ? this.merge(head, c, style) : this.program(c, style);
  }

  private merge(head: Oid, c: Change, style: MergeStyle): Outcome {
    const { repo } = this;
    const o = mergeOptions(repo, c.labels);
    for (const s of style.strategyOptions) strategyOption(o, s);
    let r: TreeMergeResult | null = null;
    try {
      r = mergeTrees(repo, c.base, head, c.theirs, o);
    } catch (e) {
      if (!(e instanceof MergeFailure)) throw e;
      if (!style.quiet) e.explain(repo);
      return "refused";
    }
    const { clean, tree } = r;
    const result = r;
    if (!this.edit((ix, wt) => (wt.refresh(ix), applyTreeMerge(repo, ix, wt, head, result, "merge")))) return "refused";
    repo.refs.setNote("AUTO_MERGE", tree);
    if (!(clean && style.quiet)) {
      printMergeMessages(repo, r);
      repo.ctx.stdout.flush();
    }
    if (clean) return "clean";
    writeText(repo.ctx.fs, repo.gitPath("MERGE_LABELS"), `${c.labels.base}\n${c.labels.ours}\n${c.labels.theirs}\n`);
    return "conflict";
  }

  private async program(c: Change, style: MergeStyle): Promise<Outcome> {
    const { ctx } = this.repo;
    const { base, theirs } = c.commits;
    this.refresh();
    const args = [`merge-${style.strategy}`, ...style.strategyOptions.map((o) => `--${o}`), base, "--", this.repo.head() ?? "HEAD", theirs];
    const { status } = await runGit(ctx, args, { cwd: this.repo.workTree ?? ctx.cwd, stdout: "inherit" });
    this.forget();
    return status === 0 ? "clean" : status === 1 ? "conflict" : "failed";
  }
}

/** Check a commit out, on a branch or detached. False when files are in the way, which was printed. ORIG_HEAD is set to `orig`. */
export async function moveHead(repo: Repository, to: Oid, branch: BStr | null, message: BStr, orig?: Oid): Promise<boolean> {
  const from = repo.head();
  const site = new Site(repo);
  if (!site.move(from === null ? repo.algo.emptyTree : repo.node(from).tree, repo.node(to).tree, "checkout", { ...(branch === null ? {} : { ref: branch }), treeish: to })) return false;
  if (orig !== undefined) repo.refs.rememberHead(orig);
  if (branch !== null) {
    // Also when the branch is there already: its hooks run, and it shows in the log of a HEAD that is on it.
    repo.refs.update(branch, to, undefined, { message });
    repo.refs.setSymref("HEAD", branch, { message });
  } else repo.refs.update("HEAD", to, from ?? undefined, { noDeref: true, message });
  await repo.hook("post-checkout", [from ?? repo.algo.nullOid, to, "1"]);
  return true;
}
