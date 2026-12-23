import type { Oid } from "../objects/hash.js";
import type { CommitNode, Repository } from "../repository.js";
import { cmp, type BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { versionCompare } from "../util/versioncmp.js";
import { wildRegExp } from "../util/wildmatch.js";
import type { Atom, AtomScope } from "./atoms.js";
import { RefItem, refKind, type RefKind } from "./item.js";
import { isPseudoRef, isValidRefName } from "./names.js";

export interface RefFilter {
  /** Prefix all refs share, such as "refs/tags/". */
  under?: BStr[];
  patterns?: BStr[];
  exclude?: BStr[];
  /** Compare patterns with short names, and let "*" match "/", as branch and tag do. */
  shortPatterns?: boolean;
  ignoreCase?: boolean;
  contains?: Oid[];
  noContains?: Oid[];
  merged?: Oid[];
  noMerged?: Oid[];
  pointsAt?: Oid[];
  /** Also HEAD and other refs outside refs/. */
  rootRefs?: boolean;
  startAfter?: BStr | null;
}

type Match = (name: BStr) => boolean;

const shortName = (name: BStr): BStr => /^refs\/(?:heads\/|tags\/|remotes\/)?([^]*)$/.exec(name)?.[1] ?? name;

/** One test for all patterns: glob, or for full names also a leading part up to a "/". */
export function refMatcher(patterns: readonly BStr[], o: { short?: boolean; ignoreCase?: boolean } = {}): Match {
  const fold = o.ignoreCase ? (s: BStr): BStr => s.toLowerCase() : (s: BStr): BStr => s;
  const tests = patterns.map((p): Match => {
    const re = wildRegExp(p, { pathname: !o.short, ignoreCase: o.ignoreCase ?? false });
    const glob: Match = (n) => re !== null && re.test(n);
    if (o.short) return glob;
    const lead = fold(p);
    return (n) => {
      const f = fold(n);
      return (f.startsWith(lead) && (f.length === lead.length || f[lead.length] === "/" || lead.endsWith("/"))) || glob(n);
    };
  });
  return (name) => {
    const n = o.short ? shortName(name) : name;
    return tests.some((t) => t(n));
  };
}

/** Smallest set of prefixes that covers every pattern. */
function prefixes(patterns: readonly BStr[]): BStr[] {
  const list = patterns.map((p) => /^[^*?[\\]*/.exec(p)![0]).sort(cmp);
  return list.filter((p, i) => !list.slice(0, i).some((q) => p.startsWith(q)));
}

/** Refs that pass a filter, in the order of their names. */
export function listRefs(repo: Repository, f: RefFilter): RefItem[] {
  const { ctx, refs } = repo;
  const out: RefItem[] = [];
  const patterns = f.patterns ?? [];
  const wanted = patterns.length ? refMatcher(patterns, { short: f.shortPatterns ?? false, ignoreCase: f.ignoreCase ?? false }) : null;
  const unwanted = f.exclude?.length ? refMatcher(f.exclude, { short: f.shortPatterns ?? false, ignoreCase: f.ignoreCase ?? false }) : null;
  const claims = new Map<Oid, BStr>();
  const points = f.pointsAt?.length ? new Set(f.pointsAt) : null;
  const take = (name: BStr, oid: Oid, symref: BStr | null, kind: RefKind): void => {
    if (wanted && !wanted(name)) return;
    if (unwanted?.(name)) return;
    const x = new RefItem(repo, name, oid, symref, kind, claims);
    if (points && !pointsAt(x, points)) return;
    out.push(x);
  };
  // A marker that no ref could follow is no marker.
  const after = f.startAfter?.startsWith("refs/") ? f.startAfter : null;
  if (f.rootRefs && !f.startAfter) for (const r of refs.backend.listRoot()) {
    if (isPseudoRef(r.name)) continue;
    const oid = refs.oid(r.name);
    if (oid) take(r.name, oid, r.symref ?? null, "root");
  }
  const under = f.under ?? (wanted && !f.shortPatterns && !f.ignoreCase ? prefixes(patterns) : [""]);
  for (const prefix of under) {
    if (prefix !== "" && !prefix.startsWith("refs/") && !"refs/".startsWith(prefix)) continue;
    for (const r of refs.list(prefix, { broken: true })) {
      if (after !== null && cmp(r.name, after) <= 0) continue;
      if (r.broken) {
        if (!isValidRefName(r.name)) ctx.warning(`ignoring ref with broken name ${r.name}`);
        else if (r.symref === undefined) ctx.warning(`ignoring broken ref ${r.name}`);
      } else take(r.name, r.oid!, r.symref ?? null, refKind(r.name));
    }
  }
  return byReach(repo, out, f);
}

/** Whether the ref, or any tag on the way to its object, points at one of the objects. */
export function pointsAt(x: RefItem, points: Set<Oid>): boolean {
  if (points.has(x.oid)) return true;
  let v = x.object;
  while (v.type === "tag") {
    v = v.target().view;
    if (points.has(v.oid)) return true;
    if (!v.exists) return false;
  }
  return false;
}

/** Apply the filters that follow history. */
export function byReach(repo: Repository, items: RefItem[], f: RefFilter): RefItem[] {
  const some = (l?: Oid[]): l is Oid[] => l !== undefined && l.length > 0;
  if (!some(f.contains) && !some(f.noContains) && !some(f.merged) && !some(f.noMerged)) return items;
  let left = items.filter((x) => x.findCommit() !== null);
  if (some(f.contains)) {
    const has = descendants(repo, f.contains);
    left = left.filter((x) => has(x.commit!));
  }
  if (some(f.noContains)) {
    const has = descendants(repo, f.noContains);
    left = left.filter((x) => !has(x.commit!));
  }
  if (some(f.merged)) {
    const in_ = reached(repo, f.merged, left);
    left = left.filter((x) => in_.has(x.commit!));
  }
  if (some(f.noMerged)) {
    const in_ = reached(repo, f.noMerged, left);
    left = left.filter((x) => !in_.has(x.commit!));
  }
  return left;
}

/** A test for "has one of `targets` in its history" that remembers what it has seen. */
function descendants(repo: Repository, targets: readonly Oid[]): (oid: Oid) => boolean {
  // null while the answer is being worked out.
  const known = new Map<Oid, boolean | null>(targets.map((t) => [t, true]));
  let lowest = Infinity;
  for (const t of targets) lowest = Math.min(lowest, repo.node(t).generation || 0);
  return (start) => {
    const stack: { node: CommitNode; next: number }[] = [];
    const enter = (oid: Oid): boolean | undefined => {
      const k = known.get(oid);
      if (k === null) throw fatal("commit ancestry contains a cycle", "OBJECT_CORRUPT");
      if (k !== undefined) return k;
      const node = repo.tryNode(oid);
      if (!node) {
        repo.ctx.error(`Could not read ${oid}`);
        repo.ctx.error(`could not parse commit ${oid}`);
        throw fatal("failed to check reachability", "OBJECT_NOT_FOUND");
      }
      if (node.generation && node.generation < lowest) {
        known.set(oid, false);
        return false;
      }
      stack.push({ node, next: 0 });
      known.set(oid, null);
      return undefined;
    };
    let result = enter(start);
    while (stack.length) {
      const top = stack[stack.length - 1]!;
      if (result === true) {
        known.set(top.node.oid, true);
        stack.pop();
        continue;
      }
      if (top.next >= top.node.parents.length) {
        known.set(top.node.oid, false);
        stack.pop();
        result = false;
        continue;
      }
      result = enter(top.node.parents[top.next++]!);
    }
    return result ?? false;
  };
}

/** Which of the refs' commits can be reached from `tips`. */
function reached(repo: Repository, tips: readonly Oid[], items: readonly RefItem[]): Set<Oid> {
  const waiting = new Set(items.map((x) => x.commit!));
  const found = new Set<Oid>();
  let lowest = Infinity;
  for (const w of waiting) lowest = Math.min(lowest, repo.node(w).generation || 0);
  const seen = new Set<Oid>(tips);
  const todo = [...tips];
  while (todo.length && waiting.size) {
    const oid = todo.pop()!;
    if (waiting.delete(oid)) found.add(oid);
    const n = repo.tryNode(oid);
    if (!n) repo.ctx.error(`Could not read ${oid}`);
    if (!n || (n.generation && n.generation <= lowest)) continue;
    for (const p of n.parents) {
      if (seen.has(p)) continue;
      seen.add(p);
      todo.push(p);
    }
  }
  return found;
}

interface SortKey {
  atom: Atom;
  reverse: boolean;
  version: boolean;
}

/** An order given by --sort options; the last one matters most. */
export class RefSort {
  private readonly keys: SortKey[];

  constructor(
    private readonly scope: AtomScope,
    specs: readonly BStr[],
    private readonly ignoreCase = false,
  ) {
    this.keys = specs.map((spec) => {
      const m = /^(-?)((?:version|v):)?([^]*)$/.exec(spec)!;
      return { atom: scope.atom(m[3]!), reverse: m[1] !== "", version: m[2] !== undefined };
    });
    this.keys.reverse();
  }

  sort(items: readonly RefItem[]): RefItem[] {
    const suffixes = items.length > 1 && this.keys.some((k) => k.version) ? versionSuffixes(this.scope) : [];
    const fold = (s: BStr): BStr => (this.ignoreCase ? s.replace(/[A-Z]+/g, (u) => u.toLowerCase()) : s);
    const rows = items.map((x) => ({
      x,
      keys: this.keys.map(({ atom, version }) => (version ? atom.text(x) : (atom.num?.(x) ?? fold(atom.text(x))))),
    }));
    rows.sort((a, b) => {
      for (let i = 0; i < this.keys.length; i++) {
        const k = this.keys[i]!;
        const [u, v] = [a.keys[i]!, b.keys[i]!];
        const c = typeof u === "number" || typeof v === "number" ? Number(u) - Number(v) : k.version ? versionCompare(u, v, suffixes) : cmp(u, v);
        if (c) return k.reverse ? -c : c;
      }
      return cmp(fold(a.x.name), fold(b.x.name)) || cmp(a.x.name, b.x.name);
    });
    return rows.map((r) => r.x);
  }
}

function versionSuffixes(scope: AtomScope): BStr[] {
  const { config, ctx } = scope.repo;
  const read = (key: BStr): { value: BStr | null }[] => {
    const all = config.all(key);
    if (!all.some((e) => e.value === null)) return all;
    ctx.error(`missing value for '${key}'`);
    return [];
  };
  const list = read("versionsort.suffix");
  const old = read("versionsort.prereleasesuffix");
  if (list.length && old.length) ctx.warning("ignoring versionsort.prereleasesuffix because versionsort.suffix is set");
  return (list.length ? list : old).map((e) => e.value ?? "");
}
