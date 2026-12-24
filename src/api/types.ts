import type { GitErrorCode } from "../util/errors.js";

/** Shapes returned by the library. Text is ordinary Unicode; ids are lower-case hex. */

export interface Person {
  name: string;
  email: string;
}
export interface Signature extends Person {
  date: Date;
  /** Minutes east of UTC. */
  timezoneOffset: number;
}

export interface Commit {
  oid: string;
  tree: string;
  parents: string[];
  author: Signature;
  committer: Signature;
  /** First paragraph on one line. */
  subject: string;
  /** Everything after the subject. */
  body: string;
  /** All of the message, without the line end after its last line. */
  message: string;
  /** Names of refs pointing here, such as "refs/heads/main". */
  refs: string[];
}

export type ChangeKind = "added" | "modified" | "deleted" | "renamed" | "copied" | "type-changed" | "unmerged";
export type ConflictKind = "both-deleted" | "added-by-us" | "deleted-by-them" | "added-by-them" | "deleted-by-us" | "both-added" | "both-modified";

export interface StatusEntry {
  path: string;
  /** Change between HEAD and the index. */
  staged: ChangeKind | null;
  /** Change between the index and the file. */
  unstaged: ChangeKind | null;
  conflict: ConflictKind | null;
  /** Previous path of a rename or copy. */
  from?: string;
  submodule?: { commitChanged: boolean; modified: boolean; untracked: boolean };
}
export interface Status {
  /** Null while HEAD is detached. */
  branch: string | null;
  /** Null before the first commit. */
  head: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  /** The upstream was configured and no longer exists. */
  upstreamGone: boolean;
  stashes: number;
  entries: StatusEntry[];
  /** Files, and directories that end in "/" when nothing in them is tracked. */
  untracked: string[];
  ignored: string[];
  /** Nothing staged, changed, conflicted or untracked. */
  clean: boolean;
}

export interface DiffLine {
  kind: "context" | "added" | "deleted";
  text: string;
  oldLine: number | null;
  newLine: number | null;
  /** The file ends here without a newline. */
  noNewline?: boolean;
}
export interface DiffHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  /** Text after the second "@@", usually the enclosing function. */
  heading: string;
  lines: DiffLine[];
}
export interface FileDiff {
  kind: ChangeKind;
  /** Null for added files. */
  oldPath: string | null;
  /** Null for deleted files. */
  newPath: string | null;
  /** As in `0o100644`; 0 when there is no file. */
  oldMode: number;
  newMode: number;
  oldOid: string | null;
  newOid: string | null;
  /** 0-100 for renames and copies. */
  similarity: number | null;
  binary: boolean;
  added: number;
  deleted: number;
  hunks: DiffHunk[];
}

export interface Branch {
  name: string;
  ref: string;
  oid: string;
  current: boolean;
  remote: boolean;
  /** As in "origin/main". */
  upstream: string | null;
  ahead: number;
  behind: number;
  /** The upstream was configured and no longer exists. */
  upstreamGone: boolean;
}
export interface Tag {
  name: string;
  /** What the tag finally points at. */
  target: string;
  /** Id of the tag object; null for lightweight tags. */
  object: string | null;
  tagger: Signature | null;
  message: string | null;
}
export interface Ref {
  name: string;
  oid: string;
  symbolicTarget: string | null;
}
export interface Remote {
  name: string;
  url: string;
  pushUrl: string;
  fetch: string[];
}
export interface StashEntry {
  index: number;
  oid: string;
  message: string;
  date: Date;
}
export interface BlameLine {
  oid: string;
  /** Line number in the commit that introduced the line. */
  originalLine: number;
  line: number;
  text: string;
  path: string;
  author: Signature;
  summary: string;
  boundary: boolean;
}
export interface GrepMatch {
  path: string;
  line: number;
  column: number;
  text: string;
  /** Set when searching a revision. */
  revision?: string;
}
export interface Worktree {
  path: string;
  head: string | null;
  branch: string | null;
  bare: boolean;
  detached: boolean;
  locked: string | null;
  prunable: string | null;
}
export interface Submodule {
  name: string;
  path: string;
  url: string | null;
  /** Commit recorded in the superproject. */
  recorded: string;
  state: "current" | "different" | "uninitialized" | "conflicted";
}
export interface TreeItem {
  path: string;
  mode: number;
  type: "blob" | "tree" | "commit";
  oid: string;
  /** Size of blobs, when asked for. */
  size: number | null;
}
export interface GitObject {
  oid: string;
  type: "commit" | "tree" | "blob" | "tag";
  data: Uint8Array;
}
export interface ReflogItem {
  oid: string;
  previous: string;
  message: string;
  who: Signature;
}

export interface ConflictSide {
  oid: string;
  mode: number;
  /** Empty for a submodule, whose commit is `oid`. */
  data: Uint8Array;
}
export interface Conflict {
  /** From the top of the work tree. */
  path: string;
  /** What both sides started from; null when each added the file. */
  base: ConflictSide | null;
  /** Null when we deleted the file. */
  ours: ConflictSide | null;
  /** Null when they deleted the file. */
  theirs: ConflictSide | null;
}

export interface MergeOutcome {
  status: "up-to-date" | "fast-forward" | "merged" | "conflicts" | "squashed";
  head: string | null;
  conflicts: string[];
}
export interface SequenceOutcome {
  /** "conflicts" leaves the operation open: resolve, `add`, then continue. */
  status: "done" | "conflicts";
  head: string | null;
  conflicts: string[];
}
export interface RefUpdate {
  /** Where it came from: a ref of the remote for a fetch, one of ours for a push. Null for a push that deletes. */
  from: string | null;
  /** The ref that was to change: one of ours for a fetch, one of the remote for a push. */
  to: string;
  status: "new" | "updated" | "forced" | "deleted" | "up-to-date" | "rejected" | "tag";
  /** Null for a ref that is new, or whose earlier commit is not known here. */
  oldOid: string | null;
  /** Null for a ref that went away. For "rejected", what was offered. */
  newOid: string | null;
  /** Why it was rejected. */
  reason?: string;
}

/** What a command printed and how it ended. */
export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  /** What kind of failure `exitCode` stands for; null for 0. */
  code: GitErrorCode | null;
  stdoutBytes: Uint8Array;
}
