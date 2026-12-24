import { copyStat, makeEntry, type Index, type IndexEntry } from "../index/index.js";
import { listTree } from "../diff/compare.js";
import { FileMerger, blobToMerge } from "../merge/driver.js";
import type { Merge3Options } from "../merge/merge3.js";
import { conflictStyle } from "../merge/options.js";
import type { Oid } from "../objects/hash.js";
import { isDir, S_IFGITLINK, S_IFMT } from "../platform/types.js";
import type { Repository } from "../repository.js";
import { revisions } from "../revision/parse.js";
import type { BStr } from "../util/bytes.js";
import { readText } from "../util/fsutil.js";
import type { SmudgeMeta } from "./convert.js";
import { Pathspec } from "./pathspec.js";
import { resetFolded } from "./reset.js";
import { WorkTree } from "./worktree.js";
import { EntryWriter } from "./writer.js";

/** Bringing single paths back from the index or from a tree. */

export interface RestoreOptions {
  /** Tree to take the paths from; the index when null. */
  tree: Oid | null;
  /** Change the index too, as far as there is a tree. */
  staged: boolean;
  worktree: boolean;
  /** Keep paths that the tree does not have. */
  overlay: boolean;
  /** For unmerged paths: write our version (2) or theirs (3). */
  stage?: 2 | 3 | null;
  /** For unmerged paths: do the merge of their contents again. */
  merge?: boolean;
  style?: Merge3Options["style"] | null;
  /** Skip unmerged paths with a warning. */
  skipUnmerged?: boolean;
  /** Include paths outside the sparse checkout. */
  ignoreSparse?: boolean;
  /** Move submodules too. */
  recurse?: boolean;
  /** Say how much was done. */
  report?: boolean;
  quiet?: boolean;
  /** Where the tree comes from, for filters that ask. */
  origin?: SmudgeMeta;
  /** Show how waiting for filters goes. */
  progress?: boolean;
}

export type Labels = NonNullable<Merge3Options["labels"]>;

/** How the sides of the conflicts in the index were called when they came about. */
export function conflictLabels(repo: Repository): Labels {
  const lines = (readText(repo.ctx.fs, repo.gitPath("MERGE_LABELS")) ?? "").split("\n");
  if (lines.length < 3 || (lines.length === 3 && lines[2] === "")) return { base: "base", ours: "ours", theirs: "theirs" };
  return { base: lines[0]!, ours: lines[1]!, theirs: lines[2]! };
}

class Restorer {
  private readonly wt: WorkTree;
  private readonly spec: Pathspec;
  private writes: IndexEntry[] = [];
  private readonly conflicts: BStr[] = [];
  private readonly removals: { path: BStr; link: boolean }[] = [];
  private failed = false;

  constructor(
    private readonly repo: Repository,
    private readonly ix: Index,
    paths: readonly BStr[],
    private readonly o: RestoreOptions,
  ) {
    this.wt = new WorkTree(repo, () => ix);
    this.wt.recurse = o.recurse ?? false;
    this.spec = Pathspec.parse(repo, paths, {}, () => this.wt.converter().attributes);
  }

  /** Decide what to do. False when something is wrong; nothing has changed then. */
  plan(): boolean {
    const { repo, ix, o } = this;
    const used = new Set<number>();
    const fromTree = new Map<BStr, IndexEntry>();
    if (o.ignoreSparse) ix.unfold();
    if (o.tree !== null) {
      const settled = resetFolded(repo, ix, o.tree, this.spec, { keep: true });
      listTree(repo, o.tree, (path, mode, oid) => {
        const old = ix.get(path);
        if (!this.spec.selects({ path, mode })) return;
        const same = old !== null && !old.intentToAdd && old.oid === oid && old.mode === mode;
        if (same && old.skipWorktree && !o.ignoreSparse) return;
        this.spec.selects({ path, mode }, used);
        if (same && o.staged) fromTree.set(path, old);
        else {
          const e = makeEntry(path, mode, oid);
          // Without a change to the index, what is noted there about the file stays as it is.
          if (same) copyStat(e, old);
          fromTree.set(path, e);
        }
      }, "", (dir) => !settled.has(dir) && this.spec.mayContain(dir));
    }
    const unmerged = new Set<BStr>();
    const gone: IndexEntry[] = [];
    for (const e of ix.rows) {
      if (e.skipWorktree && !o.ignoreSparse) continue;
      if (o.tree === null) {
        if (!this.spec.selects(e, used)) continue;
        if (e.stage === 0) this.writes.push(e);
        else unmerged.add(e.path);
      } else if (!o.overlay && !fromTree.has(e.path) && this.spec.selects(e, used)) {
        if (e.stage !== 0) unmerged.add(e.path);
        else gone.push(e);
      }
    }
    if (o.merge) this.reopen(unmerged, used);
    const missing = this.spec.unused(used);
    for (const it of missing) repo.ctx.error(`pathspec '${it.original}' did not match any file(s) known to git`, "NOT_FOUND");
    if (missing.length) return false;
    for (const path of unmerged) this.planUnmerged(path);
    if (this.failed) return false;
    this.removals.push(...gone.map((e) => ({ path: e.path, link: (e.mode & S_IFMT) === S_IFGITLINK })));
    if (o.staged && o.tree !== null) {
      for (const e of gone) ix.remove(e.path);
      ix.addMany([...fromTree.values()].filter((e) => ix.get(e.path) !== e));
    }
    this.writes.push(...fromTree.values());
    if (o.tree !== null) this.wt.useIndex({ peek: (path, stage = 0) => (stage === 0 && fromTree.get(path)) || ix.peek(path, stage) });
    return true;
  }

  /** Take resolved paths back to the conflicts they had, as far as those are known. */
  private reopen(unmerged: Set<BStr>, used: Set<number>): void {
    const { ix } = this;
    for (const path of [...(ix.resolveUndo?.keys() ?? [])]) {
      if (this.spec.matches(path, false, used) && ix.unresolve(path)) unmerged.add(path);
    }
    this.writes = this.writes.filter((e) => !unmerged.has(e.path));
  }

  private planUnmerged(path: BStr): void {
    const { repo, ix, o } = this;
    if (o.skipUnmerged && !o.quiet) repo.ctx.warning(`path '${path}' is unmerged`);
    const refuse = (what: string): void => {
      this.failed = true;
      repo.ctx.error(`path '${path}' ${what}`);
    };
    const [, ours, theirs] = ix.stages(path);
    if (o.stage) {
      const e = o.stage === 2 ? ours : theirs;
      if (e) this.writes.push(e);
      else if (!o.overlay) this.removals.push({ path, link: false });
      else if (!o.skipUnmerged) refuse(`does not have ${o.stage === 2 ? "our" : "their"} version`);
    } else if (o.merge) {
      if (ours && theirs) this.conflicts.push(path);
      else refuse("does not have all necessary versions");
    } else if (!o.skipUnmerged) refuse("is unmerged");
  }

  /** Change the files. */
  apply(): Exclude<Restored, "refused"> {
    const { repo, ix, wt, o } = this;
    if (!o.worktree) return "done";
    let good = true;
    const writer = new EntryWriter(wt, { origin: o.origin, showLate: o.progress });
    let links = 0;
    writer.prepare(this.writes);
    // What new files need as a directory makes way for them by itself.
    const dirs = new Set<BStr>();
    if (this.removals.length) for (const { path } of this.writes) for (let s = path.indexOf("/"); s >= 0; s = path.indexOf("/", s + 1)) dirs.add(path.slice(0, s));
    for (const { path, link } of this.removals) if (!dirs.has(path)) wt.remove(path, { link });
    for (const e of this.writes) {
      const isLink = (e.mode & S_IFMT) === S_IFGITLINK;
      const link = o.recurse === true && isLink;
      const st = wt.lstat(e.path, () => {});
      if (st && !link && ((isLink && isDir(st.mode)) || wt.isUnchanged(ix, e, st))) continue;
      const before = writer.written;
      writer.add(e);
      if (link) links += writer.written - before;
    }
    const complete = writer.finish();
    if (!complete && !writer.lost) good = false;
    const count = writer.written - links;
    if (this.conflicts.length) good = this.mergeAgain() && good;
    if (o.report) {
      const { ctx } = repo;
      const from = o.tree === null ? "the index" : revisions(repo).abbrev(o.tree);
      if (this.conflicts.length) ctx.err(`Recreated ${counted(this.conflicts.length, "merge conflict")}\n`);
      if (count || !this.conflicts.length) ctx.err(`Updated ${counted(count, "path")} from ${from}\n`);
    }
    return !good ? "failed" : complete ? "done" : "incomplete";
  }

  private mergeAgain(): boolean {
    const { repo, ix, wt, o } = this;
    const merger = new FileMerger(repo, wt.converter().attributes);
    const labels = conflictLabels(repo);
    const style = o.style ?? conflictStyle(repo.config);
    let good = true;
    for (const path of this.conflicts) {
      const [base, ours, theirs] = ix.stages(path);
      const r = merger.merge(base ? blobToMerge(repo, base.oid) : new Uint8Array(0), blobToMerge(repo, ours!.oid), blobToMerge(repo, theirs!.oid), { path, labels, style });
      if (r.status === "binary") repo.ctx.warning(`Cannot merge binary files: ${path} (ours vs. theirs)`);
      good = wt.checkout(ours!, { force: true, content: r.text, refreshStat: false }) && good;
    }
    return good;
  }
}

const counted = (n: number, what: string): string => `${n} ${what}${n === 1 ? "" : "s"}`;

/** "incomplete": a filter did not hand in a file it had promised. */
export type Restored = "done" | "refused" | "failed" | "incomplete";

/** Restore paths and report on them. When refused, nothing has changed. */
export function restorePaths(repo: Repository, paths: readonly BStr[], o: RestoreOptions): Restored {
  const lock = repo.lockIndex();
  try {
    const ix = repo.readIndex();
    const r = new Restorer(repo, ix, paths, o);
    if (!r.plan()) return "refused";
    const outcome = r.apply();
    if (o.staged || o.tree === null || ix.changed) ix.writeTo(lock);
    return outcome;
  } finally {
    lock.rollback();
  }
}
