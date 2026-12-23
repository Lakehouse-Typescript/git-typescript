import { messageOf } from "../commit/draft.js";
import { commentPrefix } from "../commit/message.js";
import { signOff } from "../commit/signoff.js";
import { addTrailers, parseTrailers, TrailerConfig } from "../commit/trailers.js";
import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { revisions } from "../revision/parse.js";
import { formatCommit, parsePretty } from "../revision/pretty.js";
import type { BStr } from "../util/bytes.js";

/** Texts about the commits that are applied. */

/** A commit as messages name it. */
export interface NamedCommit {
  oid: Oid;
  /** Abbreviated id. */
  short: BStr;
  /** First line of the message. */
  subject: BStr;
  /** Message without the blank lines at its start. */
  message: BStr;
}

export function namedCommit(repo: Repository, oid: Oid): NamedCommit {
  const message = messageOf(repo, oid).replace(/^(?:[ \t\r\f\v]*\n)*(?:[ \t\r\f\v]+$)?/, "");
  const nl = message.indexOf("\n");
  return { oid, short: revisions(repo).abbrev(oid), subject: nl < 0 ? message : message.slice(0, nl), message };
}

/** What conflict markers call a commit. */
export const labelOf = (c: NamedCommit): BStr => `${c.short} (${c.subject})`;

/** `oid` in full, or with title and date. */
function mention(repo: Repository, oid: Oid, reference: boolean): BStr {
  return reference ? formatCommit(repo, oid, parsePretty(repo, "reference")) : oid;
}

/** Message for undoing a commit. `parent` is given for merges. */
export function revertMessage(repo: Repository, c: NamedCommit, parent: Oid | null, reference: boolean): BStr {
  const undone = /^Revert "(?!Revert ")(.*)$/.exec(c.subject);
  const title = reference
    ? `${commentPrefix(repo)} *** SAY WHY WE ARE REVERTING ON THE TITLE LINE ***`
    : undone ? `Reapply "${undone[1]!}` : `Revert "${c.subject}"`;
  const of = parent === null ? "" : `, reversing\nchanges made to ${mention(repo, parent, reference)}`;
  return `${title}\n\nThis reverts commit ${mention(repo, c.oid, reference)}${of}.\n`;
}

/** Add the line that says where a commit was picked from. */
function addOrigin(message: BStr, oid: Oid, config: TrailerConfig): BStr {
  const line = `(cherry picked from commit ${oid})\n`;
  if (message === "") return `\n${line}`;
  const text = message.endsWith("\n") ? message : `${message}\n`;
  const { start, end } = parseTrailers(text, config, false);
  return `${text}${start === end ? "\n" : ""}${line}`;
}

export function withTrailers(repo: Repository, message: BStr, o: { origin: Oid | null; signOff: boolean; trailers?: readonly BStr[] }): BStr {
  if (o.trailers?.length) message = addTrailers(repo, message, o.trailers);
  if (o.origin === null && !o.signOff) return message;
  const config = new TrailerConfig(repo.config, repo.ctx);
  if (o.origin !== null) message = addOrigin(message, o.origin, config);
  return o.signOff ? signOff(message, repo.ident("committer"), config, { last: true }) : message;
}
