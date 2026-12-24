import type { Ident } from "../ident.js";
import { splitIdent } from "../ident.js";
import { mailmap } from "../mailmap.js";
import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { CommitQueue } from "../revision/graph.js";
import { bin, type BStr } from "../util/bytes.js";
import { approxidate, formatTz, parseDate } from "../util/date.js";
import { fatal } from "../util/errors.js";
import { posixRegExp, usesUtf8 } from "../util/regex.js";
import { forNewCommit } from "./draft.js";

export interface AuthorOptions {
  /** Take the person and date from this commit. */
  from?: { oid: Oid; shown: BStr } | null;
  /** Value of --author: "Name <email>" or part of the name of someone who made a commit. */
  author?: BStr | null;
  /** Value of --date. */
  date?: BStr | null;
}

/** Who wrote the next commit, and when: options first, then the reused commit, then the environment. */
export function chooseAuthor(repo: Repository, o: AuthorOptions): Ident {
  const { env, clock } = repo.ctx;
  let name = env["GIT_AUTHOR_NAME"];
  let email = env["GIT_AUTHOR_EMAIL"];
  let date: BStr | undefined = env["GIT_AUTHOR_DATE"];
  if (o.from) {
    const line = authorLine(repo, o.from.oid);
    if (line === null) throw fatal(`commit '${o.from.shown}' lacks author header`);
    const who = splitIdent(forNewCommit(repo, o.from.oid, line));
    if (!who) throw fatal(`commit '${o.from.shown}' has malformed author line`);
    ({ name, email } = who);
    date = who.date ? `@${who.date.time} ${formatTz(who.date.tz)}` : undefined;
  }
  if (o.author != null) {
    const text = o.author.includes(">") ? o.author : findPerson(repo, o.author);
    const who = splitIdent(text);
    if (!who) throw fatal("malformed --author parameter");
    ({ name, email } = who);
  }
  if (o.date != null) {
    const exact = parseDate(o.date, clock);
    const guess = exact ? null : approxidate(o.date, clock);
    if (guess && !guess.ok) throw fatal(`invalid date format: ${o.date}`);
    // Early ones are mistakes in all likelihood.
    if (guess && guess.time < 1e8) throw fatal(`invalid date format: @${guess.time}`);
    const at = exact ?? { time: guess!.time, tz: clock.offset(guess!.time) };
    date = `@${at.time} ${formatTz(at.tz)}`;
  }
  return repo.ident("author", { name, email, date });
}

function authorLine(repo: Repository, oid: Oid): BStr | null {
  const text = bin(repo.odb.read(oid, "commit").data);
  const head = text.slice(0, text.indexOf("\n\n") + 1);
  return /(?:^|\n)author ([^\n]*)/.exec(head)?.[1] ?? null;
}

/** The author of the newest commit whose author matches. */
export function findPerson(repo: Repository, pattern: BStr): BStr {
  const wanted = posixRegExp(pattern, { ignoreCase: true, utf8: usesUtf8(repo.ctx.env), from: "header" });
  const seen = new Set<Oid>();
  const queue = new CommitQueue();
  const add = (oid: Oid): void => {
    if (seen.has(oid)) return;
    seen.add(oid);
    queue.push(repo.node(oid));
  };
  for (const r of repo.refs.list()) {
    const c = r.oid === null ? null : repo.peelTo(r.oid, "commit");
    if (c !== null) add(c);
  }
  const head = repo.head();
  if (head !== null) add(head);
  for (let c = queue.pop(); c; c = queue.pop()) {
    const who = splitIdent(authorLine(repo, c.oid) ?? "");
    if (who) {
      const known = mailmap(repo).map(who.name, who.email);
      const text = `${known.name} <${known.email}>`;
      if (wanted.test(text)) return text;
    }
    c.parents.forEach(add);
  }
  throw fatal(`--author '${pattern}' is not 'Name <email>' and matches no existing author`);
}
