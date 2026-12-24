import { formatIdent, type Ident } from "../ident.js";
import { encodeCommit, type CommitData } from "../objects/commit.js";
import type { Oid } from "../objects/hash.js";
import { copyRewrittenNotes } from "../notes/rewrite.js";
import { awaitHook } from "../hooks.js";
import type { Repository } from "../repository.js";
import { bin, isAscii, type BStr } from "../util/bytes.js";
import { ExitError } from "../util/errors.js";
import { readText, removeFile, removeTree } from "../util/fsutil.js";
import { isUtf8Name, fixUtf8 } from "./encoding.js";
import { signBuffer, splitSignature } from "./signature.js";

/** Making commits and moving branches onto them: shared by every command that records something. */

export interface NewCommit {
  tree: Oid;
  parents: readonly Oid[];
  message: BStr;
  /** Ident or raw "Name <email> time zone"; default: from the environment and configuration. */
  author?: Ident | BStr;
  committer?: Ident | BStr;
  /** Default: i18n.commitEncoding. */
  encoding?: BStr | null;
  /** Further headers, such as mergetag. */
  extra?: readonly { key: BStr; value: BStr }[];
  /** false: unsigned. A key id, or "" for the default key. undefined: ask commit.gpgSign. */
  sign?: BStr | false;
}

/** Store a commit object. References stay as they are. */
export function createCommit(repo: Repository, c: NewCommit): Oid {
  const { ctx } = repo;
  if (c.message.includes("\0")) {
    ctx.error("a NUL byte in commit log message not allowed.");
    throw new ExitError(1);
  }
  const line = (role: "author" | "committer", v: Ident | BStr | undefined): BStr => (typeof v === "string" ? v : formatIdent(v ?? repo.ident(role)));
  const encoding = c.encoding ?? repo.config.get("i18n.commitencoding") ?? "UTF-8";
  const utf8 = isUtf8Name(encoding);
  let author = line("author", c.author);
  let committer = line("committer", c.committer);
  let { message } = c;
  let extra = c.extra ?? [];
  if (utf8 && !(isAscii(message) && isAscii(author) && isAscii(committer))) {
    const fixed = [author, committer, message].map(fixUtf8);
    const more = extra.map((h) => ({ key: h.key, value: fixUtf8(h.value) }));
    if (fixed[0] !== author || fixed[1] !== committer || fixed[2] !== message || more.some((h, i) => h.value !== extra[i]!.value)) {
      ctx.err("Warning: commit message did not conform to UTF-8.\nYou may want to amend it after fixing the message, or set the config\nvariable i18n.commitEncoding to the encoding your project uses.\n");
      [author, committer, message] = fixed as [BStr, BStr, BStr];
      extra = more;
    }
  }
  const fields = { tree: c.tree, parents: c.parents, author, committer, encoding: utf8 ? null : encoding, message };
  const sign = c.sign ?? (repo.config.bool("commit.gpgsign", false) ? "" : false);
  if (sign !== false) {
    const sig = signBuffer(repo, bin(encodeCommit({ ...fields, extra })), sign === "" ? null : sign);
    extra = [...extra, { key: repo.algo.name === "sha1" ? "gpgsig" : "gpgsig-sha256", value: sig.replace(/\n+$/, "") }];
  }
  return repo.odb.write("commit", encodeCommit({ ...fields, extra }));
}

/** Further headers that a rewritten commit keeps: a signature would not match any more. */
export const keptHeaders = (c: CommitData): CommitData["extra"] => c.extra.filter((h) => h.key !== "gpgsig" && h.key !== "gpgsig-sha256");

/** Headers that keep the signed tags among the merged objects, so that they can be checked later. */
export function mergeTagHeaders(repo: Repository, merged: readonly Oid[]): { key: BStr; value: BStr }[] {
  const out: { key: BStr; value: BStr }[] = [];
  for (const oid of merged) {
    const o = repo.odb.read(oid);
    if (o.type !== "tag") continue;
    const text = bin(o.data);
    if (splitSignature(text).signature !== "") out.push({ key: "mergetag", value: text.replace(/\n$/, "") });
  }
  return out;
}

/** First line of a message, for reflogs. */
export function firstLine(message: BStr): BStr {
  const nl = message.indexOf("\n");
  return nl < 0 ? message : message.slice(0, nl);
}

/** What the reflog calls this operation: GIT_REFLOG_ACTION, or `fallback`. */
export function reflogAction(repo: Repository, fallback: BStr): BStr {
  return repo.ctx.env["GIT_REFLOG_ACTION"] || fallback;
}

/** Move the current branch (or detached HEAD) to a new commit. `old` is what must be there; null for an unborn branch. */
export function advanceHead(repo: Repository, oid: Oid, old: Oid | null, message: BStr): void {
  repo.refs.update("HEAD", oid, old, { message });
}

/** Whether nothing follows the commit being picked or reverted. */
function isLastPick(repo: Repository): boolean {
  const todo = readText(repo.ctx.fs, repo.gitPath("sequencer/todo"));
  return todo !== null && todo.split("\n").filter((l) => /^[ \t]*[^ \t#]/.test(l)).length <= 1;
}

/** Files that describe an unfinished merge, pick or revert. */
export function clearOperationState(repo: Repository): void {
  const { fs } = repo.ctx;
  let picking = false;
  for (const r of ["CHERRY_PICK_HEAD", "REVERT_HEAD"]) {
    if (repo.refs.note(r) === null) continue;
    repo.refs.setNote(r, null);
    picking = true;
  }
  if (picking && isLastPick(repo)) removeTree(fs, repo.gitPath("sequencer"));
  for (const f of ["MERGE_HEAD", "MERGE_MSG", "MERGE_MODE", "MERGE_LABELS", "SQUASH_MSG"]) removeFile(fs, repo.gitPath(f));
  repo.refs.setNote("AUTO_MERGE", null);
}

// ---- hooks

export interface CommitHookOptions {
  /** Index the commit is made from, when it is not the usual one. */
  indexFile?: BStr;
  /** No editor will be shown. */
  noEditor?: boolean;
}

function commitHookEnv(repo: Repository, o: CommitHookOptions): Record<string, BStr> {
  const env: Record<string, BStr> = { GIT_INDEX_FILE: o.indexFile ?? repo.ctx.env["GIT_INDEX_FILE"] ?? repo.shownGitPath("index") };
  if (o.noEditor) env["GIT_EDITOR"] = ":";
  return env;
}

/** Run one of the hooks around a commit. False when it refused. */
export function commitHook(repo: Repository, name: string, args: readonly BStr[] = [], o: CommitHookOptions = {}): boolean {
  const r = repo.hook(name, [...args], { env: commitHookEnv(repo, o) });
  return r === null || r === 0;
}
/** The same for hooks that may take long while the index is locked: a signal still finds us listening. */
export async function awaitCommitHook(repo: Repository, name: string, args: readonly BStr[] = [], o: CommitHookOptions = {}): Promise<boolean> {
  const r = await awaitHook(repo, name, args, { env: commitHookEnv(repo, o) });
  return r === null || r === 0;
}

/** Take care of what hangs on commits that were replaced: notes, and whatever the post-rewrite hook does. */
export function postRewrite(repo: Repository, command: "amend" | "rebase", pairs: readonly (readonly [Oid, Oid])[]): void {
  if (!pairs.length) return;
  copyRewrittenNotes(repo, command, pairs);
  repo.hook("post-rewrite", [command], { stdin: () => pairs.map(([a, b]) => `${a} ${b}\n`).join("") });
}
