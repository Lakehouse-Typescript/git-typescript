import { diffTreeIndex, diffTrees, side } from "../diff/compare.js";
import { diffcore } from "../diff/diffcore.js";
import { DiffOptions } from "../diff/options.js";
import type { ShowContext } from "../diff/output.js";
import type { DiffPair, DiffSide } from "../diff/types.js";
import type { Oid } from "../objects/hash.js";
import { isLnk, isReg } from "../platform/types.js";
import type { CommitNode, Repository } from "../repository.js";
import { TreeLookup } from "../revision/tree-lookup.js";
import { unbin, type BStr } from "../util/bytes.js";
import type { GitDate } from "../util/date.js";
import { Origin } from "./origin.js";

/** File contents that belong to no commit, blamed as if they were committed on top of `parents`. */
export interface Draft {
  node: CommitNode;
  path: BStr;
  mode: number;
  text: BStr;
  who: { name: BStr; email: BStr; date: GitDate };
  summary: BStr;
}

/** Files of commits, and where they were in a parent. */
export class Versions {
  private readonly known = new Map<Oid, Map<BStr, Origin>>();
  private readonly opts: DiffOptions;
  private readonly trees: TreeLookup;

  constructor(
    private readonly repo: Repository,
    private readonly cx: ShowContext,
    readonly draft: Draft | null,
  ) {
    this.trees = new TreeLookup(repo);
    this.opts = new DiffOptions(repo);
    this.opts.recursive = true;
  }

  /** The versions looked at so far in a commit, latest first. */
  in(commit: CommitNode): Origin[] {
    return [...(this.known.get(commit.oid)?.values() ?? [])].reverse();
  }
  /** Drop the versions of a commit that nothing refers to. */
  forget(commit: CommitNode): void {
    const files = this.known.get(commit.oid);
    if (!files) return;
    for (const [path, o] of files) if (!o.blamed) files.delete(path);
    if (!files.size) this.known.delete(commit.oid);
  }

  make(commit: CommitNode, path: BStr, mode: number, oid: Oid): Origin {
    let files = this.known.get(commit.oid);
    if (!files) this.known.set(commit.oid, (files = new Map()));
    const o = files.get(path) ?? new Origin(commit, path, mode, oid);
    files.delete(path);
    files.set(path, o);
    return o;
  }

  /** The file at `path`, if the commit has one there. */
  at(commit: CommitNode, path: BStr): Origin | null {
    const known = this.known.get(commit.oid)?.get(path);
    if (known) return this.make(commit, path, known.mode, known.oid);
    const e = this.trees.at(commit.tree, path);
    return e && isBlob(e.mode) ? this.make(commit, path, e.mode, e.oid) : null;
  }

  /** The file under the name it had in a parent that has nothing at its path. */
  renamed(o: Origin, parent: CommitNode): Origin | null {
    const opts = this.opts.clone();
    opts.detectRename = "rename";
    const pairs = this.changes(o.commit, parent, opts).filter((p) => p.two.mode === 0 || (p.one.mode === 0 && p.two.path === o.path));
    if (!pairs.some((p) => p.two.path === o.path && p.two.mode !== 0)) return null;
    const found = diffcore(pairs, opts, this.cx).find((p) => p.two.path === o.path && p.status === "R");
    return found ? this.make(parent, found.one.path, found.one.mode, found.one.oid) : null;
  }

  /** What a commit did to the files of a parent. */
  changes(commit: CommitNode, parent: CommitNode, opts = this.opts): DiffPair[] {
    const { repo, draft } = this;
    if (commit !== draft?.node) return diffTrees(repo, parent.tree, commit.tree, opts);
    const pairs = diffTreeIndex(repo, parent.tree, repo.readIndex(), null, opts, { cached: true });
    const mine: DiffSide = side(draft.path, draft.mode, "", { data: unbin(draft.text) });
    const own = pairs.find((p) => p.two.path === draft.path && p.two.mode !== 0);
    if (own) own.two = mine;
    return pairs;
  }

  /** Every file of a commit. */
  all(commit: CommitNode): DiffPair[] {
    return diffTrees(this.repo, commit.tree, null, this.opts);
  }
}

export const isBlob = (mode: number): boolean => isReg(mode) || isLnk(mode);
