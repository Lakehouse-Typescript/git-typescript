import type { Oid } from "../objects/hash.js";
import { RefRejected } from "../refs/backend.js";
import type { Rejection, RefTransaction } from "../refs/transaction.js";
import type { Repository } from "../repository.js";
import { isAncestor } from "../revision/graph.js";
import { revisions } from "../revision/parse.js";
import type { BStr } from "../util/bytes.js";
import { GitError } from "../util/errors.js";
import type { FetchHead } from "./fetch-head.js";
import type { FetchRow, FetchTable } from "./fetch-table.js";
import type { FetchTarget } from "./ref-map.js";

export interface StoreOptions {
  remote: BStr;
  /** What happened, for reflogs. */
  action: BStr;
  force: boolean;
  dryRun: boolean;
  /** Tell forced updates from ordinary ones, which takes a look at the history. */
  showForced: boolean;
}

/** The changes to our refs that one fetch makes, all at the end. */
export class RefUpdates {
  /** New values. */
  readonly news: Oid[] = [];
  /** Refs of ours that could not be updated. */
  private readonly refused = new Set<BStr>();
  private readonly rows: { row: FetchRow; dst: BStr | null }[] = [];

  constructor(
    private readonly repo: Repository,
    private readonly table: FetchTable,
    private readonly head: FetchHead,
    private readonly transaction: RefTransaction,
    private readonly o: StoreOptions,
  ) {}

  /** Plan for some refs and note them in FETCH_HEAD. False when some cannot be updated. */
  add(targets: readonly FetchTarget[]): boolean {
    const { repo, head, news } = this;
    const batch: { row: FetchRow; dst: BStr | null }[] = [];
    let ok = true;
    for (const t of inOrder(repo, targets, head.on)) {
      head.add(t);
      const row = plan(repo, t, this.o);
      batch.push({ row, dst: t.dst });
      if (row.flag === "!") ok = false;
      else if (row.flag !== "=") news.push(t.oid);
      if (t.dst !== null && row.flag !== "=" && row.flag !== "!") ok = this.queue(t.dst, t.oid, row) && ok;
    }
    // A refusal spoils the columns of its batch.
    for (const b of batch) b.row.loose = !ok;
    this.rows.push(...batch);
    return ok;
  }

  private queue(dst: BStr, oid: Oid, row: Planned): boolean {
    const { transaction, o } = this;
    if (o.dryRun) return true;
    const refuse = (why: BStr): false => {
      this.repo.ctx.error(why);
      this.refused.add(dst);
      return false;
    };
    const before = transaction.rejections.length;
    try {
      transaction.update(dst, oid, row.old, { message: `${o.action}: ${row.log}` });
    } catch (e) {
      if (!(e instanceof RefRejected)) throw e;
      return refuse(e.message);
    }
    const r = transaction.rejections[before];
    return r === undefined || refuse(r.message);
  }

  /** Make the changes, each on its own merits. False when some were not possible. */
  commit(): boolean {
    const { transaction, refused } = this;
    transaction.commit();
    const news = transaction.rejections.filter((r) => !refused.has(r.given));
    for (const r of news) refused.add(r.given);
    return complain(this.repo, news, this.o.remote);
  }

  /** Put it all into the table. */
  show(): void {
    for (const { row, dst } of this.rows) {
      if (row.flag === "!") this.repo.ctx.because("REF_CONFLICT");
      if (dst !== null && this.refused.has(dst) && row.flag !== "=" && row.flag !== "!") this.table.row({ ...row, flag: "!", note: "unable to update local ref" });
      else this.table.row(row);
    }
  }
}

/** Say why updates were set aside. True when none were. */
export function complain(repo: Repository, rejections: readonly Rejection[], remote: BStr): boolean {
  const { ctx } = repo;
  let hinted = false;
  if (rejections.length) ctx.because("REF_CONFLICT");
  for (const r of rejections) {
    if (hinted || r.reason !== "refname conflict") ctx.error(r.message);
    else ctx.error(`some local refs could not be updated; try running\n 'git remote prune ${remote}' to remove any old, conflicting branches`);
    hinted ||= r.reason === "refname conflict";
  }
  return !rejections.length;
}

/** What is to be merged comes first, what FETCH_HEAD leaves out last. */
function inOrder(repo: Repository, targets: readonly FetchTarget[], look: boolean): FetchTarget[] {
  // Only commits can be merged.
  if (look) for (const t of targets) if (t.use === "merge" && !repo.commitGraph?.get(t.oid) && repo.peelTo(t.oid, "commit") === null) t.use = "not-for-merge";
  return (["merge", "not-for-merge", "none"] as const).flatMap((use) => targets.filter((t) => t.use === use));
}

interface Planned extends FetchRow {
  /** The end of the reflog message. */
  log: BStr;
}

/** Decide about one ref without touching it. */
function plan(repo: Repository, t: FetchTarget, o: StoreOptions): Planned {
  const { refs, algo, odb } = repo;
  const base = { from: t.name, to: t.dst, new: t.oid, old: algo.nullOid, log: "" };
  const [word, what] = kindOf(t.name);
  if (t.dst === null) return { ...base, flag: "*", summary: word };
  if (!odb.has(t.oid)) throw new GitError("NOT_FOUND", `object ${t.oid} not found`);
  const old = t.old === undefined ? refs.oid(t.dst) : t.old;
  if (old !== null) base.old = old;
  if (old === t.oid) return { ...base, flag: "=", summary: "[up to date]" };
  const force = o.force || t.force;
  if (old !== null && t.dst.startsWith("refs/tags/")) {
    if (force) return { ...base, flag: "t", summary: "[tag update]", log: "updating tag" };
    return { ...base, flag: "!", summary: "[rejected]", note: "would clobber existing tag" };
  }
  const before = old === null ? null : commitAt(repo, old);
  const now = commitAt(repo, t.oid);
  if (before === null || now === null) return { ...base, flag: "*", summary: `[new ${what === "head" ? "branch" : what}]`, log: `storing ${what}` };
  const names = revisions(repo);
  const span = (dots: string): BStr => `${names.abbrev(before)}${dots}${names.abbrev(t.oid)}`;
  if (!o.showForced || isAncestor(repo, before, now)) return { ...base, flag: " ", summary: span(".."), log: "fast-forward" };
  if (force) return { ...base, flag: "+", summary: span("..."), note: "forced update", log: "forced-update" };
  return { ...base, flag: "!", summary: "[rejected]", note: "non-fast-forward" };
}

function commitAt(repo: Repository, oid: Oid): Oid | null {
  return repo.odb.has(oid) ? repo.peelTo(oid, "commit") : null;
}

function kindOf(name: BStr): [word: BStr, what: "head" | "tag" | "ref"] {
  if (name.startsWith("refs/tags/")) return ["tag", "tag"];
  if (name.startsWith("refs/heads/")) return ["branch", "head"];
  if (name.startsWith("refs/remotes/")) return ["remote-tracking branch", "ref"];
  return ["branch", "ref"];
}
