import { createCommit } from "../commit/create.js";
import { FileMerger } from "../merge/driver.js";
import { isOid, type Oid } from "../objects/hash.js";
import { parseCommit } from "../objects/commit.js";
import { isValidRefName } from "../refs/names.js";
import { mergeBases } from "../revision/graph.js";
import { revisions } from "../revision/parse.js";
import type { Repository } from "../repository.js";
import { adviceOn } from "../util/advice.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { isDirectory, mkdirs, readDirOrEmpty, removeTree } from "../util/fsutil.js";
import { listWorktrees } from "../worktree/linked.js";
import { COMBINE } from "./combine.js";
import { moveNotesRef } from "./commit.js";
import { NotesTree } from "./tree.js";

export const STRATEGIES = ["manual", "ours", "theirs", "union", "cat_sort_uniq"] as const;
export type MergeStrategy = (typeof STRATEGIES)[number];
export const isStrategy = (s: BStr): s is MergeStrategy => (STRATEGIES as readonly string[]).includes(s);

/** What a merge that waits for the user leaves in the git directory. */
const PARTIAL = "NOTES_MERGE_PARTIAL";
const TARGET = "NOTES_MERGE_REF";
export const WORKTREE = "NOTES_MERGE_WORKTREE";

export interface NotesMergeOptions {
  /** The ref to merge into, a full name. */
  ours: BStr;
  /** Anything that names a commit with notes; one that does not exist counts as empty. */
  theirs: BStr;
  strategy: MergeStrategy;
  /** Gets every message with its importance: 1 for conflicts up to 4 for details. */
  tell?: (level: number, message: string) => void;
}

interface Conflict {
  oid: Oid;
  base: Oid | null;
  ours: Oid | null;
  theirs: Oid | null;
}

const short = (oid: Oid): BStr => oid.slice(0, 7);

/** Merge notes into another notes ref. False when conflicts were left for the user in the merge work tree. */
export function mergeNotes(repo: Repository, o: NotesMergeOptions): boolean {
  const tell = o.tell ?? ((): void => {});
  const ours = notesCommit(repo, "local", o.ours);
  const theirs = notesCommit(repo, "remote", o.theirs);
  const message = `Merged notes from ${o.theirs} into ${o.ours}`;
  if (theirs === null) {
    if (ours === null) throw fatal(`Cannot merge empty notes ref (${o.theirs}) into empty notes ref (${o.ours})`);
    return true;
  }
  if (ours === null) {
    moveNotesRef(repo, o.ours, theirs, null, message);
    return true;
  }
  const [base, ...more] = mergeBases(repo, ours, theirs);
  if (base === undefined) tell(4, "No merge base found; doing history-less merge");
  else if (more.length) tell(3, `Multiple merge bases found. Using the first (${short(base)})`);
  else tell(4, `One merge base found (${short(base)})`);
  tell(4, `Merging remote commit ${short(theirs)} into local commit ${short(ours)} with merge-base ${short(base ?? repo.algo.nullOid)}`);
  if (theirs === base) {
    tell(2, "Already up to date.");
    return true;
  }
  if (ours === base) {
    tell(2, "Fast-forward");
    moveNotesRef(repo, o.ours, theirs, ours, message);
    return true;
  }
  const merge = new NotesMerge(repo, new NotesTree(repo, o.ours, ours), o, tell);
  const unmerged = merge.run(base ?? null, theirs);
  tell(4, `Merge result: ${unmerged.length} unmerged notes and a ${merge.notes.dirty ? "dirty" : "clean"} notes tree`);
  const list = unmerged.length ? `\n\nConflicts:\n${unmerged.map((u) => `\t${u}\n`).join("")}` : "";
  const commit = createCommit(repo, { tree: merge.notes.write(), parents: [ours, theirs], message: message + list, sign: false });
  if (!unmerged.length) {
    moveNotesRef(repo, o.ours, commit, ours, message);
    return true;
  }
  repo.refs.update(PARTIAL, commit, undefined, { message: `notes: ${message}` });
  const other = listWorktrees(repo).find((w) => !w.current && repo.openRefs(w.gitDir).symref(TARGET) === o.ours);
  if (other) throw fatal(`a notes merge into ${o.ours} is already in-progress at ${other.path}`);
  repo.refs.setSymref(TARGET, o.ours);
  return false;
}

/** Null for a ref that could exist but does not. */
function notesCommit(repo: Repository, side: string, name: BStr): Oid | null {
  const oid = revisions(repo).find(name, { quiet: true })?.oid ?? null;
  if (oid === null) {
    if (isValidRefName(name)) return null;
    throw fatal(`Failed to resolve ${side} notes ref '${name}'`, "REVISION_NOT_FOUND");
  }
  const commit = repo.peelTo(oid, "commit");
  if (commit !== null) return commit;
  const type = repo.odb.typeOf(oid);
  if (type !== null) repo.ctx.error(`object ${oid} is a ${type}, not a commit`);
  throw fatal(`Could not parse ${side} commit ${oid} (${name})`, "OBJECT_TYPE_MISMATCH");
}

class NotesMerge {
  private readonly merger: FileMerger;
  private readonly unmerged: Oid[] = [];

  constructor(
    private readonly repo: Repository,
    /** Our notes, changed as the merge goes on. */
    readonly notes: NotesTree,
    private readonly o: NotesMergeOptions,
    private readonly tell: (level: number, message: string) => void,
  ) {
    this.merger = new FileMerger(repo);
  }

  /** Bring in what they changed; returns the objects whose notes need the user. */
  run(base: Oid | null, theirs: Oid): Oid[] {
    const read = (commit: Oid | null): Map<Oid, Oid> => new Map([...new NotesTree(this.repo, "", commit).entries()].map((e) => [e.oid, e.note]));
    const [was, mine, yours] = [read(base), read(this.notes.tip), read(theirs)];
    for (const oid of [...new Set([...was.keys(), ...yours.keys()])].sort()) {
      const [b, m, y] = [was, mine, yours].map((notes) => notes.get(oid) ?? null) as [Oid | null, Oid | null, Oid | null];
      if (y === b || y === m) continue;
      if (m === b) this.take(oid, y);
      else this.settle({ oid, base: b, ours: m, theirs: y });
    }
    return this.unmerged;
  }

  private take(oid: Oid, note: Oid | null): void {
    if (note === null) this.notes.remove(oid);
    else this.notes.set(oid, note);
  }

  private settle(c: Conflict): void {
    const { strategy } = this.o;
    switch (strategy) {
      case "manual":
        this.leave(c);
        return;
      case "ours":
        this.tell(2, `Using local notes for ${c.oid}`);
        return;
      case "theirs":
        this.tell(2, `Using remote notes for ${c.oid}`);
        this.take(c.oid, c.theirs);
        return;
      default:
        this.tell(2, `Concatenating ${strategy === "union" ? "" : "unique lines in "}local and remote notes for ${c.oid}`);
        if (c.theirs !== null) this.notes.set(c.oid, c.theirs, COMBINE[strategy === "union" ? "concatenate" : strategy]);
    }
  }

  /** Write a conflict to the merge work tree. */
  private leave(c: Conflict): void {
    const { repo, o } = this;
    this.tell(2, `Auto-merging notes for ${c.oid}`);
    if (!this.unmerged.length) startWorktree(repo);
    this.unmerged.push(c.oid);
    this.notes.remove(c.oid);
    let text: Uint8Array;
    if (c.ours === null || c.theirs === null) {
      const [gone, left] = c.ours === null ? [o.ours, o.theirs] : [o.theirs, o.ours];
      this.tell(1, `CONFLICT (delete/modify): Notes for object ${c.oid} deleted in ${gone} and modified in ${left}. Version from ${left} left in tree.`);
      text = repo.blob((c.ours ?? c.theirs)!);
    } else {
      this.tell(1, `CONFLICT (${c.base === null ? "add/add" : "content"}): Merge conflict in notes for object ${c.oid}`);
      const base = c.base === null ? new Uint8Array(0) : repo.blob(c.base);
      const r = this.merger.merge(base, repo.blob(c.ours), repo.blob(c.theirs), { path: c.oid, labels: { ours: o.ours, theirs: o.theirs } });
      if (r.status === "binary") repo.ctx.warning(`Cannot merge binary files: ${c.oid} (${o.ours} vs. ${o.theirs})`);
      ({ text } = r);
    }
    repo.ctx.fs.writeFile(`${repo.gitPath(WORKTREE)}/${c.oid}`, text, { mode: 0o666 });
  }
}

function startWorktree(repo: Repository): void {
  const { ctx } = repo;
  const dir = repo.gitPath(WORKTREE);
  if (readDirOrEmpty(ctx.fs, dir).length) {
    const files = repo.shownGitPath("NOTES_MERGE_*");
    throw fatal(
      adviceOn(ctx, repo.config, "resolveConflict")
        ? `You have not concluded your previous notes merge (${files} exists).\nPlease, use 'git notes merge --commit' or 'git notes merge --abort' to commit/abort the previous merge before you start a new notes merge.`
        : `You have not concluded your notes merge (${files} exists).`,
      "MERGE_CONFLICT",
    );
  }
  mkdirs(ctx.fs, dir);
}

/** Record a merge whose conflicts the user has settled in the merge work tree. */
export function finishNotesMerge(repo: Repository, tell: (level: number, message: string) => void = () => {}): void {
  const { ctx, refs } = repo;
  const tip = refs.oid(PARTIAL);
  if (tip === null) throw fatal(`failed to read ref ${PARTIAL}`, "REF_NOT_FOUND");
  const type = repo.odb.typeOf(tip);
  if (type !== "commit") {
    if (type !== null) ctx.error(`object ${tip} is a ${type}, not a commit`);
    throw fatal(`could not find commit from ${PARTIAL}.`, "OBJECT_TYPE_MISMATCH");
  }
  const partial = parseCommit(repo.odb.read(tip, "commit").data, tip);
  const target = refs.symref(TARGET) ?? TARGET;
  const notes = new NotesTree(repo, target, tip);
  tell(3, `Committing notes in notes merge worktree at ${repo.shownGitPath(WORKTREE)}`);
  for (const { name } of readDirOrEmpty(ctx.fs, repo.gitPath(WORKTREE))) {
    if (!isOid(name, repo.algo)) tell(3, `Skipping non-SHA1 entry '${repo.shownGitPath(`${WORKTREE}/${name}`)}'`);
    else notes.set(name, repo.odb.write("blob", ctx.fs.readFile(repo.gitPath(`${WORKTREE}/${name}`))));
  }
  const { parents, author, message } = partial;
  const commit = createCommit(repo, { tree: notes.write(), parents, author, message, sign: false });
  moveNotesRef(repo, target, commit, parents[0] ?? null, message);
  abortNotesMerge(repo, tell);
}

/** Forget about a merge; the notes stay as they were. False when there never was a merge work tree. */
export function abortNotesMerge(repo: Repository, tell: (level: number, message: string) => void = () => {}): boolean {
  const { ctx, refs } = repo;
  for (const name of [PARTIAL, TARGET]) if (refs.readRaw(name)) refs.delete(name, undefined, { noDeref: true });
  tell(3, `Removing notes merge worktree at ${repo.shownGitPath(WORKTREE)}/*`);
  const dir = repo.gitPath(WORKTREE);
  if (!isDirectory(ctx.fs, dir)) return false;
  for (const { name } of readDirOrEmpty(ctx.fs, dir)) removeTree(ctx.fs, `${dir}/${name}`);
  return true;
}
