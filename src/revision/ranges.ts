import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { fatal, GitError } from "../util/errors.js";
import { mergeBases } from "./graph.js";
import { revisions, type Found, type FindOptions } from "./parse.js";

/** One object that a revision argument stands for. */
export interface RevisionItem {
  oid: Oid;
  name: BStr;
  exclude: boolean;
  /** Side of `a...b`. */
  side?: "left" | "right";
  /** Added by the notation, like the merge bases of `a...b`, not named by the person. */
  implied?: boolean;
  /** Named without a `^`, but the start of a range all the same; as a parent it counts no more than other excluded commits. */
  turned?: boolean;
  /** The commit itself in `a^!` and `a^-n`. */
  self?: boolean;
  /** Full name of a ref that came with --branches and the like, where `name` is a short one. */
  ref?: BStr;
  mode?: number;
  path?: BStr;
  tree?: Oid;
}

export interface RangeOptions extends FindOptions {
  /** Names that turn out to be missing count as nothing. */
  ignoreMissing?: boolean;
  /** Missing objects that a remote promised are no revisions, but they may have parents. */
  promised?: (oid: Oid) => boolean;
  /** Told of missing objects; true to keep them. */
  lost?: (oid: Oid, name: BStr) => boolean;
  /** Reject anything but single objects. */
  single?: boolean;
}

/** Position of the ".." that splits `a..b` or `a...b`, or null. */
export function splitRange(arg: BStr): { left: BStr; right: BStr; symmetric: boolean } | null {
  const at = arg.indexOf("..");
  if (at < 0) return null;
  const symmetric = arg[at + 2] === ".";
  const left = arg.slice(0, at);
  const right = arg.slice(at + (symmetric ? 3 : 2));
  // ".." alone is the parent directory.
  if (left === "" && right === "" && !symmetric) return null;
  return { left: left || "HEAD", right: right || "HEAD", symmetric };
}

/**
 * Resolve `a`, `^a`, `a..b`, `a...b`, `a^@`, `a^!` and `a^-n`. Null when the
 * argument is no revision.
 */
export function expandRevision(repo: Repository, arg: BStr, o: RangeOptions = {}): RevisionItem[] | null {
  const rev = revisions(repo);
  const range = o.single ? null : splitRange(arg);
  if (range) {
    const items = expandRange(repo, arg, range, o);
    if (items) return items;
  }
  const exclude = arg.startsWith("^");
  const name = exclude ? arg.slice(1) : arg;
  if (!o.single) {
    const m = /^([^]+)\^(@|!|-(\d*))$/.exec(name);
    if (m) {
      const items = expandParents(repo, m[1]!, m[2]!, m[3], exclude, o);
      if (items) return items;
    }
  }
  const f = rev.find(name, o);
  if (!f) return o.ignoreMissing ? [] : null;
  if (f.path === undefined && !repo.odb.tryInfo(f.oid) && !repo.tryNode(f.oid)) {
    if (o.ignoreMissing) return [];
    if (o.promised?.(f.oid)) return null;
    if (!o.lost?.(f.oid, name)) throw fatal(`bad object ${name}`, "OBJECT_NOT_FOUND");
  }
  return [{ ...f, name, exclude }];
}

function expandRange(repo: Repository, arg: BStr, r: { left: BStr; right: BStr; symmetric: boolean }, o: RangeOptions): RevisionItem[] | null {
  const rev = revisions(repo);
  const find = (s: BStr): Found | null => rev.find(s, { ...o, want: r.symmetric ? "commit" : "committish" });
  const from = find(r.left);
  const to = from && find(r.right);
  if (!from || !to) return null;
  const a = from.oid;
  const b = to.oid;
  const bad = (): GitError => fatal(r.symmetric ? `Invalid symmetric difference expression ${arg}` : `Invalid revision range ${arg}`, "REVISION_NOT_FOUND");
  if (!repo.odb.has(a) || !repo.odb.has(b)) {
    if (o.ignoreMissing) return [];
    throw bad();
  }
  if (!r.symmetric) {
    return [
      { ...from, name: r.left, exclude: true },
      { ...to, name: r.right, exclude: false },
    ];
  }
  const [left, right] = [a, b].map((oid) => revisions(repo).commitOf(oid));
  if (!left || !right) {
    if (o.ignoreMissing) return [];
    throw bad();
  }
  const items: RevisionItem[] = mergeBases(repo, left, right).map((m) => ({ oid: m, name: m, exclude: true, implied: true }));
  items.push({ oid: a, name: r.left, exclude: false, side: "left" }, { oid: b, name: r.right, exclude: false, side: "right" });
  return items;
}

function expandParents(repo: Repository, base: BStr, op: BStr, digits: BStr | undefined, exclude: boolean, o: RangeOptions): RevisionItem[] | null {
  const f = revisions(repo).find(base, { ...o, want: "committish" });
  if (!f) return o.ignoreMissing ? [] : null;
  if (!repo.odb.has(f.oid)) {
    if (o.ignoreMissing) return [];
    if (o.promised?.(f.oid)) return op === "@" ? [] : null;
    throw fatal(`bad object ${base}`, "OBJECT_NOT_FOUND");
  }
  const c = repo.peelTo(f.oid, "commit");
  if (c === null) return null;
  const { parents } = repo.node(c);
  for (const p of parents) {
    if (repo.odb.has(p)) continue;
    repo.ctx.error(`Could not read ${p}`);
    throw fatal(`unable to parse commit ${base}`, "OBJECT_NOT_FOUND");
  }
  const self: RevisionItem = { oid: f.oid, name: base, exclude, self: true };
  const list = (ps: readonly Oid[], hide: boolean): RevisionItem[] => ps.map((p) => ({ oid: p, name: base, exclude: hide, implied: true }));
  if (op === "@") return list(parents, exclude);
  if (op === "!") return [...list(parents, !exclude), self];
  const n = digits ? Number(digits) : 1;
  if (n < 1 || n > parents.length) return null;
  return [...list([parents[n - 1]!], !exclude), self];
}
