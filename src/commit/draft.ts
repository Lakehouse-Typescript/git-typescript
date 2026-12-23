import type { NamedFile } from "../cli/filename.js";
import type { Repository } from "../repository.js";
import { bin, type BStr } from "../util/bytes.js";
import { fatal, strerror } from "../util/errors.js";
import { exists, readText } from "../util/fsutil.js";
import type { Oid } from "../objects/hash.js";
import { formatCommit } from "../revision/pretty.js";
import { reencode, sameEncoding } from "../worktree/convert.js";
import { commentFor } from "./comment.js";
import { commentLines, commentPrefix, cutAtScissors, scissorsNotice, stripSpace, type Cleanup } from "./message.js";
import { signOff } from "./signoff.js";
import { TrailerConfig } from "./trailers.js";

export type FixupKind = "fixup" | "amend" | "reword";

export interface DraftSource {
  /** From -m. */
  message: BStr | null;
  /** From -F; "-" is standard input. */
  file: NamedFile | null;
  /** From -C, -c and --amend. */
  reuse: { oid: Oid; shown: BStr } | null;
  fixup: { kind: FixupKind; oid: Oid } | null;
  squash: Oid | null;
  /** The commit to squash into is also the one whose message is reused. */
  sameSquash: boolean;
  template: NamedFile | null;
  whence: "commit" | "merge" | "cherry-pick" | "rebase";
  cleanup: Cleanup;
  signOff: boolean;
}

export interface Draft {
  text: BStr;
  /** Arguments for the prepare-commit-msg hook. */
  origin: BStr[];
  comment: BStr;
  /** The scissors line is already there. */
  cut: boolean;
}

/** Message of a commit in the encoding that new commits get. */
export const messageOf = (repo: Repository, oid: Oid): BStr => forNewCommit(repo, oid, repo.commit(oid).message);
/** Author of a commit in that encoding. */
export const authorOf = (repo: Repository, oid: Oid): BStr => forNewCommit(repo, oid, repo.commit(oid).author);

/** Text that comes from a commit, for use in another one. */
export function forNewCommit(repo: Repository, oid: Oid, text: BStr): BStr {
  const to = repo.config.get("i18n.commitencoding") ?? "UTF-8";
  const from = repo.commit(oid).encoding ?? "UTF-8";
  return sameEncoding(from, to) ? text : (reencode(text, from, to) ?? text);
}

const subject = (repo: Repository, oid: Oid): BStr => formatCommit(repo, oid, { kind: "user", text: "%s" }, { encoding: repo.config.get("i18n.commitencoding") ?? "UTF-8" });

/** The message as it goes into the editor or, without one, to the hooks. */
export function draftMessage(repo: Repository, s: DraftSource): Draft {
  const { ctx } = repo;
  let text = "";
  let origin: BStr[] = [];
  let fromTemplate = false;
  let mergeText = "";
  const read = (name: BStr): BStr | null => readText(ctx.fs, repo.gitPath(name));
  if (s.squash !== null) text = s.sameSquash ? "squash! " : `squash! ${subject(repo, s.squash)}\n\n`;
  if (s.message !== null && s.fixup === null) {
    text += s.message;
    origin = ["message"];
  } else if (s.file !== null) {
    text += readMessageFile(repo, s.file);
    origin = ["message"];
  } else if (s.reuse) {
    text += messageOf(repo, s.reuse.oid).replace(/^\n+/, "");
    origin = ["commit", s.reuse.shown];
  } else if (s.fixup) {
    text += fixupMessage(repo, s.fixup, s.message ?? "");
    origin = ["message"];
  } else if ((mergeText = read("MERGE_MSG") ?? "") !== "" || exists(ctx.fs, repo.gitPath("MERGE_MSG"))) {
    const squash = read("SQUASH_MSG");
    text += (squash ?? "") + mergeText;
    origin = [squash === null ? "merge" : "squash"];
  } else if (exists(ctx.fs, repo.gitPath("SQUASH_MSG"))) {
    text += read("SQUASH_MSG");
    origin = ["squash"];
  } else if (s.template) {
    text += readTemplate(repo, s.template);
    origin = ["template"];
    fromTemplate = true;
  }
  if (s.squash !== null && !s.reuse) origin = ["message", ""];

  const plain = commentPrefix(repo);
  const cut = cutAtScissors(mergeText, plain) !== mergeText;
  if (s.whence !== "commit" && s.cleanup === "scissors" && !cut) text += scissorsNotice(plain);
  if (!fromTemplate && s.cleanup !== "verbatim") text = tidyEnd(text);
  if (s.signOff) text = signOff(text, repo.ident("committer"), new TrailerConfig(repo.config, ctx));
  return { text, origin, comment: commentFor(repo, text), cut: s.whence !== "commit" && s.cleanup === "scissors" };
}

/** Clean up everything but comments, which the user may still want to see. */
const tidyEnd = (text: BStr): BStr => stripSpace(text);

export function readTemplate(repo: Repository, file: NamedFile): BStr {
  if (file.path === "") throw fatal("could not read '': No such file or directory");
  try {
    return bin(repo.ctx.fs.readFile(file.path));
  } catch (e) {
    throw fatal(`could not read '${file.shown}': ${strerror(e)}`);
  }
}

function readMessageFile(repo: Repository, file: NamedFile): BStr {
  const { ctx } = repo;
  if (file.path === "-") {
    if (ctx.stdin.isTTY) ctx.err("(reading log message from standard input)\n");
    return bin(ctx.stdin.readAll());
  }
  try {
    return bin(ctx.fs.readFile(file.path));
  } catch (e) {
    throw fatal(`could not read log file '${file.shown}': ${strerror(e)}`);
  }
}

/** "fixup! subject" plus any -m text, or "amend! subject" with the message to replace. */
function fixupMessage(repo: Repository, { kind, oid }: { kind: FixupKind; oid: Oid }, more: BStr): BStr {
  const title = subject(repo, oid);
  if (kind === "fixup") return `fixup! ${title}\n\n${more}`;
  let body = messageOf(repo, oid);
  if (title.startsWith("amend! ")) body = body.slice(/^\n*(?:[^\n]*\S[^\n]*(?:\n|$))+/.exec(body)?.[0].length ?? 0);
  return `amend! ${title}\n\n${body.replace(/^\n+/, "")}`;
}

const REASONS = {
  merge: ["a merge", "MERGE_HEAD"],
  "cherry-pick": ["a cherry-pick", "CHERRY_PICK_HEAD"],
  rebase: ["a cherry-pick", "CHERRY_PICK_HEAD"],
} as const;

/** What the editor shows between the message and the status. */
export function draftHelp(d: Draft, o: { whence: DraftSource["whence"]; cleanup: Cleanup; emptyOk: boolean; people: readonly BStr[] }): BStr {
  const { comment } = d;
  let out = "";
  if (o.whence !== "commit") {
    const [what, ref] = REASONS[o.whence];
    out += commentLines(`\nIt looks like you may be committing ${what}.\nIf this is not correct, please run\n\tgit update-ref -d ${ref}\nand try again.\n`, comment) + "\n";
  }
  out += "\n";
  if (o.cleanup === "scissors") {
    if (!d.cut) out += scissorsNotice(comment);
  } else {
    const kept = o.cleanup !== "strip";
    const fate = kept ? "kept; you may remove them yourself if you want to." : o.emptyOk ? "ignored." : "ignored, and an empty message aborts the commit.";
    out += commentLines(`Please enter the commit message for your changes. Lines starting\nwith '${comment}' will be ${fate}\n${kept && !o.emptyOk ? "An empty message aborts the commit.\n" : ""}`, comment);
  }
  if (o.people.length) out += commentLines(`\n${o.people.map((p) => p + "\n").join("")}`, comment);
  return out + comment + "\n";
}

/** Nothing but sign-offs from the given line on. */
export function onlySignoffs(text: BStr, from = 0): boolean {
  return text.slice(from).split("\n").every((l) => /^[ \t\r]*$/.test(l) || l.startsWith("Signed-off-by: "));
}
