import { commentPrefix } from "../commit/message.js";
import { DiffOptions } from "../diff/options.js";
import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { revisions } from "../revision/parse.js";
import { RevisionQuery } from "../revision/rev-list.js";
import { adviceText } from "../util/advice.js";
import { trimStartBytes, type BStr } from "../util/bytes.js";
import { namedCommit, type NamedCommit } from "./message.js";
import { moveFixups } from "./plan.js";
import { HistoryError } from "./rewrite.js";
import { MARKER, SquashText } from "./squash-text.js";
import { item } from "./todo.js";

/** Choosing commits that become one, and what the new one says. */

/** The commits that `args` select, oldest first. */
export function squashRange(repo: Repository, args: readonly BStr[]): Oid[] {
  const q = new RevisionQuery(repo, {
    diff: new DiffOptions(repo),
    unknown: (rest, i) => {
      throw new HistoryError(`unrecognized argument: ${rest[i]}`);
    },
  });
  const s = q.settings;
  s.reverse = true;
  q.parse(args);
  if (!s.reverse || s.boundary || (s.sort !== "none" && s.sort !== "topo")) repo.ctx.warning("ignoring rev-list options that would change how the range is walked");
  s.reverse = true;
  s.boundary = false;
  s.sort = "topo";
  s.ancestryPath ??= [];
  s.simplifyHistory = false;
  q.noWalk = null;
  if (!q.exclude.length) throw new HistoryError("not a '<base>..<tip>' revision range");
  const range = [...q.walk()].map((c) => c.oid);
  checkShape(repo, range);
  return range;
}

/** One commit can only stand for all of them if they hang together, with a single one at the end. */
function checkShape(repo: Repository, range: readonly Oid[]): void {
  const [base] = range;
  if (base === undefined) throw new HistoryError("the revision range is empty");
  const below = repo.node(base).parents;
  if (!below.length) throw new HistoryError("cannot squash down to root commit");
  if (range.length < 2) throw new HistoryError("the revision range holds a single commit; nothing to squash");
  const known = new Set([...range, ...below]);
  const tips = new Set(range);
  const short = (oid: Oid): string => revisions(repo).abbrev(oid);
  for (const oid of range) {
    for (const p of repo.node(oid).parents) {
      if (!known.has(p)) throw new HistoryError(`parent ${short(p)} of commit ${short(oid)} is outside the revision range`);
      tips.delete(p);
    }
  }
  if (tips.size > 1) throw new HistoryError("the revision range contains more than one tip commit");
}

/** Refuse when a branch would be left with commits that are squashed. */
export function refuseBranchesInto(repo: Repository, range: readonly Oid[]): void {
  const inside = new Set(range);
  const tip = range[range.length - 1]!;
  const stuck = new Set(range);
  stuck.delete(tip);
  const branches = repo.refs.list("refs/heads/").filter((r) => r.symref === undefined && r.oid !== null);
  if (!branches.length) return;
  const below = repo.node(range[0]!).parents.map((p) => `^${p}`);
  const free = new Set([tip]);
  for (const { oid } of RevisionQuery.parse(repo, ["--branches", ...below, "--topo-order", "--reverse"]).walk()) {
    if (inside.has(oid)) continue;
    const { parents } = repo.node(oid);
    if (parents.some((p) => free.has(p))) free.add(oid);
    else if (parents.some((p) => stuck.has(p))) stuck.add(oid);
  }
  const names = branches.filter((r) => stuck.has(r.oid!)).map((r) => `  ${r.name.slice("refs/heads/".length)}\n`);
  if (!names.length) return;
  const advice = adviceText(repo.ctx, repo.config, "historyUpdateRefs", "Use --update-refs=head to rewrite only the current branch and leave such branches untouched.");
  throw new HistoryError(`the following branches cannot be rewritten as descendants of the squashed commit:\n${names.join("").slice(0, -1)}`, advice);
}

interface Member extends NamedCommit {
  /** The marker at the start of the subject. */
  kind: string | undefined;
  /** Belongs to the first commit. */
  first: boolean;
}

/**
 * The message for all of `range`. With `edit` it holds all of them, for the user to combine;
 * otherwise it is that of the first commit, with the changes that commits made for it ask for.
 */
export function combineMessages(repo: Repository, range: readonly Oid[], edit: boolean): BStr {
  const members: Member[] = [];
  const base = readMember(repo, range[0]!);
  const own = new OwnMessage(repo, base, edit);
  const common = base.kind === undefined ? null : stripMarker(base.subject);
  members.push({ ...base, first: true });
  for (const oid of range.slice(1)) {
    const c = readMember(repo, oid);
    const first = c.kind === undefined ? false : meantForFirst(repo, members, common, c.subject);
    if (first === null) throw new HistoryError(`cannot squash ${c.short} (${c.subject}): its target is not being squashed`);
    own.add(c, first);
    members.push({ ...c, first });
  }
  return edit ? allMessages(repo, members) : own.message;
}

function readMember(repo: Repository, oid: Oid): Omit<Member, "first"> {
  const c = namedCommit(repo, oid);
  return { ...c, message: complete(c.message), kind: MARKER.exec(c.subject)?.[1] };
}

/** With a line break at the end. */
const complete = (text: BStr): BStr => (text === "" || text.endsWith("\n") ? text : `${text}\n`);

const stripMarker = (title: BStr): BStr => title.replace(MARKER, "").replace(/^[ \t\n\r\f\v]+/, "");

/** Whether a commit with this title is meant for the first one; null when it is for none of them. `common` is what the first one is itself meant for. */
function meantForFirst(repo: Repository, members: readonly Member[], common: BStr | null, title: BStr): boolean | null {
  let hit: Member | undefined;
  let rest = title;
  while (!hit && MARKER.test(rest)) {
    rest = stripMarker(rest);
    hit = members.findLast((m) => m.subject === rest) ?? byId(members, rest) ?? members.findLast((m) => m.kind === undefined && m.subject.startsWith(rest));
  }
  if (hit) return hit.first;
  if (common === null) return null;
  for (rest = title; MARKER.test(rest); ) {
    rest = stripMarker(rest);
    if (common.startsWith(rest)) return true;
  }
  const oid = /^[0-9a-f]{4,}$/.test(rest) ? revisions(repo).tryCommit(rest) : null;
  return oid !== null && namedCommit(repo, oid).subject === common ? true : null;
}

function byId(members: readonly Member[], name: BStr): Member | undefined {
  return /^[0-9a-f]{4,}$/.test(name) ? members.findLast((m) => m.oid.startsWith(name)) : undefined;
}

/** What the first commit says after the others had their way. */
class OwnMessage {
  message: BStr;
  private kind: string | undefined;

  constructor(
    private readonly repo: Repository,
    private readonly base: Omit<Member, "first">,
    /** Somebody else puts the message together. */
    private readonly edit: boolean,
  ) {
    this.kind = base.kind;
    this.message = base.message;
  }

  add(c: Omit<Member, "first">, first: boolean): void {
    const { kind, base } = this;
    if (c.kind === undefined || c.kind === "fixup") return;
    const text = trimStartBytes(c.message.slice(c.subject.length));
    const what = `${c.short} (${c.subject})`;
    if (c.kind === "amend" && text === "") return this.repo.ctx.warning(`ignoring ${what}: message body is empty`);
    if (this.edit) return;
    if (!first) throw new HistoryError(`cannot squash ${what} that does not target base commit without '--edit'`);
    const please = "please combine them using '--edit'";
    if (c.kind === "amend") {
      if (kind === "squash") throw new HistoryError(`squashing ${what} would overwrite 'squash!' message, ${please}`);
      this.message = kind === undefined ? text : withTitle(retitle(base.subject, "amend"), text);
      if (kind !== undefined) this.kind = "amend";
      return;
    }
    if (kind !== "fixup" && kind !== "squash") throw new HistoryError(`squashing ${what} would discard its message, ${please}`);
    if (kind === "fixup") this.message = withTitle(retitle(base.subject, "squash"), text);
    else if (text !== "") this.message += `\n${text}`;
    this.kind = "squash";
  }
}

const withTitle = (title: BStr, text: BStr): BStr => (text === "" ? `${title}\n` : `${title}\n\n${text}`);
const retitle = (subject: BStr, kind: string): BStr => subject.replace(MARKER, `${kind}!`);

/** All messages, each below the commit it is meant for, with notes that tell what becomes of them. */
function allMessages(repo: Repository, members: readonly Member[]): BStr {
  const t = new SquashText(commentPrefix(repo));
  const by = new Map(members.map((m) => [m.oid, m]));
  const list = moveFixups(repo, members.map((m) => item("pick", m.oid, "")), new Map());
  const kindOf = (i: number): string => (list[i]!.kind === "pick" ? "pick" : list[i]!.flag !== "" ? "amend" : list[i]!.kind);
  let out = t.combination(list.length);
  list.forEach((x, i) => {
    const { message } = by.get(x.oid!)!;
    const kind = kindOf(i);
    let skip = kind === "fixup";
    if (kind === "pick") {
      // An amend! takes its place, unless somebody added to it before.
      let next = i + 1;
      while (next < list.length && kindOf(next) === "fixup") next++;
      skip = next < list.length && kindOf(next) === "amend";
    }
    out += `${i ? "\n" : ""}${skip ? t.skipped(i + 1) : t.kept(i + 1)}\n`;
    out += skip ? t.comment(message) : kind === "pick" ? message : t.commentPurpose(message, true);
  });
  return out;
}
