import { isNullOid, type Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { isValidRefName } from "../refs/names.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import type { RemoteRef } from "./remote-refs.js";
import { excluded, fillGlob, globPart, type Refspec } from "./refspec.js";
import { remotesOf, type Remote } from "./remote.js";

/** One ref to fetch and what becomes of it here. */
export interface FetchTarget {
  /** Name on the server, or an object id. */
  name: BStr;
  oid: Oid;
  /** Asked for by its id. */
  exact: boolean;
  /** Our ref for it. */
  dst: BStr | null;
  /** What that was when the plan was made. */
  old?: Oid | null;
  force: boolean;
  /** How FETCH_HEAD mentions it, if at all. */
  use: "merge" | "not-for-merge" | "none";
}

type Named = Pick<RemoteRef, "name" | "oid">;

export type TagMode = "follow" | "all" | "none";

export interface MapOptions {
  tags: TagMode;
  /** Replaces the remote's own refspecs when it comes to where refs named on the command line go. */
  refmap?: readonly Refspec[] | null;
  /** Keep everything below refs/prefetch/. */
  prefetch?: boolean;
  /** Get tags as if the remote's refspecs named them. */
  pruneTags?: boolean;
}

export interface RefMap {
  targets: FetchTarget[];
  /** Tags that point into the history we get should come along. */
  followTags: boolean;
}

/** The places where a possibly shortened name is looked for, best first. */
export const LOOKUP: readonly ((name: BStr) => BStr)[] = [
  (n) => n,
  (n) => `refs/${n}`,
  (n) => `refs/tags/${n}`,
  (n) => `refs/heads/${n}`,
  (n) => `refs/remotes/${n}`,
  (n) => `refs/remotes/${n}/HEAD`,
];

/** Every tag, to its own place. */
export const ALL_TAGS: Refspec = { raw: "refs/tags/*:refs/tags/*", force: false, negative: false, pattern: true, matching: false, exact: false, src: "refs/tags/*", dst: "refs/tags/*" };

/** Work out what to fetch: what the command line names, or else what is set up for the remote. */
export function mapRefs(repo: Repository, remote: Remote, theirs: readonly RemoteRef[], named: readonly Refspec[], o: MapOptions): RefMap {
  const listed = theirs.filter((r) => r.name !== "HEAD" || r.pending || !isNullOid(r.oid));
  const byName = new Map(listed.map((r) => [r.name, r]));
  const setUp = [...remote.fetchSpecs, ...(o.pruneTags ? [ALL_TAGS] : [])];
  const own = o.prefetch ? prefetched(setUp) : setUp;
  const specs = o.prefetch ? prefetched(named) : named;
  let targets: FetchTarget[] = [];
  let followTags = o.tags === "follow";
  const aside: FetchTarget[] = [];
  if (specs.length) {
    for (const s of specs) targets.push(...valid(repo, matching(repo, listed, byName, s, "merge")));
    followTags &&= specs.some((s) => s.dst !== null);
    // Refs that were asked for go to their usual places, too.
    const places = o.refmap ?? own.filter((s) => s !== ALL_TAGS);
    const got = targets.filter((t) => !t.exact);
    const gotBy = new Map(got.map((t) => [t.name, t]));
    for (const s of places) {
      // What is set up by its id is of use whatever else was asked for.
      if (!s.negative && (s.pattern || s.exact || lookUp(gotBy, s.src))) aside.push(...valid(repo, matching(repo, got, gotBy, s, "none")));
    }
  } else {
    if (o.refmap) throw fatal("--refmap option is only meaningful with command-line refspec(s)", "INVALID_ARGUMENT");
    targets = usual(repo, remote, listed, byName, own, o.prefetch ?? false);
    followTags &&= targets.some((t) => t.dst !== null);
  }
  if (o.tags === "all") targets.push(...matching(repo, listed, byName, ALL_TAGS, "not-for-merge"));
  else if (followTags) targets.push(...tagsToFollow(repo, theirs, targets));
  // Exceptions hold for tags as well, but what is left out still counts as near them.
  const except = specs.length ? specs : own;
  const all = unique(repo, [...targets, ...aside].filter((t) => !excluded(except, t.name)));
  for (const t of all) t.old = t.dst === null ? null : repo.refs.oid(t.dst);
  return { targets: all, followTags };
}

/** What a fetch without refspecs gets. */
function usual(repo: Repository, remote: Remote, listed: readonly RemoteRef[], byName: ReadonlyMap<BStr, RemoteRef>, specs: readonly Refspec[], prefetch: boolean): FetchTarget[] {
  const all = remotesOf(repo);
  const branch = all.currentBranch();
  const merge = branch && branch.remote === remote.name ? branch.merge : [];
  if (!specs.length && !merge.length) {
    // HEAD has no place of its own to be kept in.
    if (prefetch) return [];
    const head = byName.get("HEAD");
    if (!head) throw fatal("couldn't find remote ref HEAD", "NOT_FOUND");
    return [{ name: "HEAD", oid: head.oid, exact: false, dst: null, force: false, use: "merge" }];
  }
  const told = branch !== null && branch.remote !== null && branch.merge.length > 0;
  const out: FetchTarget[] = [];
  specs.forEach((s, i) => {
    const found = valid(repo, matching(repo, listed, byName, s, "not-for-merge"));
    // Without other instructions the first ref that is spelled out is the one to merge.
    if (i === 0 && !told && !s.pattern && found[0]) found[0].use = "merge";
    out.push(...found);
  });
  for (const m of merge) {
    const there = out.filter((t) => LOOKUP.some((f) => f(m) === t.name));
    for (const t of there) t.use = "merge";
    if (there.length) continue;
    const r = lookUp(byName, m);
    if (r) out.push({ name: r.name, oid: r.oid, exact: false, dst: null, force: false, use: "merge" });
  }
  return out;
}

function lookUp<T extends Named>(byName: ReadonlyMap<BStr, T>, name: BStr): T | null {
  for (const f of LOOKUP) {
    const r = byName.get(f(name));
    if (r) return r;
  }
  return null;
}

function matching(repo: Repository, listed: readonly Named[], byName: ReadonlyMap<BStr, Named>, s: Refspec, use: FetchTarget["use"]): FetchTarget[] {
  if (s.negative) return [];
  const { force } = s;
  if (s.pattern) {
    const symbolic = symbolicFor(repo, s);
    return listed.flatMap((r) => {
      const part = globPart(s.src, r.name);
      if (part === null) return [];
      const dst = s.dst === null ? null : fillGlob(s.dst, part);
      return dst !== null && symbolic.has(dst) ? [] : [{ name: r.name, oid: r.oid, exact: false, dst, force, use }];
    });
  }
  const dst = s.dst === null ? null : localName(s.dst);
  if (s.exact) return [{ name: s.src, oid: s.src.toLowerCase(), exact: true, dst, force, use }];
  const r = lookUp(byName, s.src);
  if (!r) throw fatal(`couldn't find remote ref ${s.src}`, "NOT_FOUND");
  return [{ name: r.name, oid: r.oid, exact: false, dst, force, use }];
}

/** Symbolic refs of ours in reach of a pattern. They keep what they stand for; only a refspec with their name changes that. */
function symbolicFor(repo: Repository, s: Refspec): ReadonlySet<BStr> {
  if (!s.pattern || s.dst === null) return new Set();
  const there = repo.refs.list(s.dst.slice(0, s.dst.indexOf("*")), { broken: true });
  return new Set(there.filter((r) => r.symref !== undefined).map((r) => r.name));
}

/** Full name for a destination that may lack its beginning. */
export function localName(name: BStr): BStr {
  if (name.startsWith("refs/")) return name;
  return /^(heads|tags|remotes)\//.test(name) ? `refs/${name}` : `refs/heads/${name}`;
}

/** Refspecs that keep to refs/prefetch/. Tags are left alone, and so is what has no destination. */
function prefetched(specs: readonly Refspec[]): Refspec[] {
  return specs.flatMap((s) => {
    if (s.negative) return [s];
    if (s.dst === null) return s.raw.endsWith(":") ? [{ ...s, dst: "refs/prefetch/" }] : [];
    if (s.src.startsWith("refs/tags/")) return [];
    return [{ ...s, force: true, dst: `refs/prefetch/${s.dst.replace(/^refs\//, "")}` }];
  });
}

/** Tags we lack whose objects are here or on their way. */
export function tagsToFollow(repo: Repository, theirs: readonly RemoteRef[], wanted: readonly FetchTarget[]): FetchTarget[] {
  const { odb, refs } = repo;
  const coming = new Set(wanted.map((t) => t.oid));
  const near = (oid: Oid): boolean => coming.has(oid) || odb.has(oid, true);
  const out: FetchTarget[] = [];
  for (const r of theirs) {
    if (!r.name.startsWith("refs/tags/") || r.name.endsWith("^{}") || refs.exists(r.name)) continue;
    if (!near(r.oid) && !(r.peeled !== undefined && near(r.peeled))) continue;
    out.push({ name: r.name, oid: r.oid, exact: false, dst: r.name, force: false, use: "not-for-merge" });
  }
  return out;
}

function valid(repo: Repository, targets: readonly FetchTarget[]): FetchTarget[] {
  return targets.filter((t) => {
    if (t.dst === null || (t.dst.startsWith("refs/") && isValidRefName(t.dst))) return true;
    if (t.dst !== "HEAD") repo.ctx.error(`* Ignoring funny ref '${t.dst}' locally`);
    return false;
  });
}

/** Every ref of ours can only come from one ref of theirs. */
function unique(repo: Repository, targets: readonly FetchTarget[]): FetchTarget[] {
  const seen = new Map<BStr, FetchTarget>();
  return targets.filter((t) => {
    if (t.dst === null) return true;
    const before = seen.get(t.dst);
    if (!before) {
      seen.set(t.dst, t);
      return true;
    }
    if (before.name === t.name) return false;
    if (t.use !== "none") throw fatal(`Cannot fetch both ${before.name} and ${t.name} to ${t.dst}`, "INVALID_ARGUMENT");
    if (before.use === "none") throw fatal(`${t.dst} tracks both ${before.name} and ${t.name}`, "INVALID_ARGUMENT");
    repo.ctx.warning(`${t.dst} usually tracks ${t.name}, not ${before.name}`);
    return false;
  });
}

/** What to ask a server for that lists only refs starting in certain ways. */
export function refPrefixes(repo: Repository, remote: Remote, named: readonly Refspec[], o: { tags: TagMode; pruneTags: boolean; head: boolean }): BStr[] {
  const out: BStr[] = [];
  const add = (specs: readonly Refspec[]): void => {
    for (const s of specs) {
      if (s.negative || s.exact) continue;
      if (s.pattern) out.push(s.src.slice(0, s.src.indexOf("*")));
      else for (const f of LOOKUP) out.push(f(s.src));
    }
  };
  if (named.length) {
    add(named);
    // There may be nothing here but ids.
    if (o.tags !== "none") out.push("refs/tags/");
    return out;
  }
  const specs = remote.fetchSpecs;
  add(specs);
  if (o.pruneTags) out.push("refs/tags/");
  const branch = remotesOf(repo).currentBranch();
  const merge = branch && branch.remote === remote.name ? branch.merge : [];
  out.push(...merge);
  if (!specs.length && !merge.length) out.push("HEAD");
  if (o.tags !== "none") out.push("refs/tags/");
  if (specs.length && o.head) out.push("HEAD");
  return out;
}
