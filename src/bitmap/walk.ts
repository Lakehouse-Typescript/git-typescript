import { parseTag } from "../objects/commit.js";
import type { ObjectType, Oid } from "../objects/hash.js";
import { eachTreeEntry } from "../objects/tree.js";
import { nameHash } from "../packs/name-hash.js";
import type { Repository } from "../repository.js";
import type { FilterSpec } from "../revision/filter.js";
import { CommitQueue } from "../revision/graph.js";
import { unwrapTags } from "../revision/objects.js";
import { bin, type BStr } from "../util/bytes.js";
import { fatal, GitError } from "../util/errors.js";
import { Bits } from "./bits.js";
import { TYPE_ORDER } from "./file.js";
import type { BitmapIndex } from "./open.js";
import type { PseudoMerge } from "./pseudo-merge-file.js";

export interface BitmapQuery {
  include: readonly Oid[];
  exclude?: readonly Oid[];
  filter?: FilterSpec | null;
  /** Filter objects named directly, too. */
  filterProvided?: boolean;
}

/** An object that no bit of the index stands for. */
export interface ExtraObject {
  oid: Oid;
  type: ObjectType;
  hash: number;
}

/** Whether bitmaps can tell what a filter leaves out. */
export function canFilter(f: FilterSpec): boolean {
  if (f.kind === "tree") return f.depth === 0;
  if (f.kind === "combine") return f.parts.every(canFilter);
  return f.kind === "blob:none" || f.kind === "blob:limit" || f.kind === "type";
}

/**
 * Finds what some commits lead to and others do not. Commits without a bitmap are
 * walked until one with a bitmap comes up.
 */
export class BitmapWalk {
  /** The answer. */
  found: Bits = new Bits();
  /** Everything the excluded commits lead to. */
  excluded: Bits | null = null;
  /** Bits from the size of the index on stand for these. */
  readonly extra: ExtraObject[] = [];
  private readonly extraBits = new Map<Oid, number>();
  private readonly named = new Bits();
  private readonly stats = { pseudo_merges_satisfied: 0, pseudo_merges_cascades: 0, "bitmap/hits": 0, "bitmap/misses": 0, "bitmap/roots_with_bitmap": 0, "bitmap/roots_without_bitmap": 0 };

  constructor(
    readonly repo: Repository,
    readonly index: BitmapIndex,
    readonly query: BitmapQuery,
  ) {}

  /** Null when bitmaps cannot answer this. */
  static run(repo: Repository, index: BitmapIndex, query: BitmapQuery): BitmapWalk | null {
    if (query.filter && !canFilter(query.filter)) return null;
    if (query.exclude?.length) query = settle(query, query.exclude);
    if (query.include.length === 0) return null;
    const walk = new BitmapWalk(repo, index, query);
    if (query.exclude?.length && !query.exclude.some((oid) => walk.knows(oid))) return null;
    walk.run();
    return walk;
  }

  private run(): void {
    const { repo, query, stats } = this;
    const { trace } = repo.ctx;
    if (query.exclude?.length) {
      const { config, ctx } = repo;
      const boundary = ctx.envBool("GIT_TEST_PACK_USE_BITMAP_BOUNDARY_TRAVERSAL", config.bool("pack.usebitmapboundarytraversal", config.bool("feature.experimental", false)));
      const label = boundary ? "haves/boundary" : "haves/classic";
      trace.enter("pack-bitmap", label);
      this.excluded = this.reach(query.exclude, null, true);
      trace.leave("pack-bitmap", label);
    }
    this.found = this.reach(query.include, this.excluded, false);
    if (this.excluded) this.found.andNot(this.excluded);
    if (query.filter) this.applyFilter(query.filter);
    for (const [k, v] of Object.entries(stats)) trace.data("bitmap", k, v);
  }

  // ---- bits

  /** Whether an object, or what a tag stands for, has a bit. */
  private knows(oid: Oid): boolean {
    const { source } = this.index;
    if (source.find(oid) >= 0) return true;
    const end = unwrapTags(this.repo, oid);
    return source.find(end.oid) >= 0 || end.tags.some((t) => source.find(t.oid) >= 0);
  }

  bitOf(oid: Oid): number {
    const bit = this.index.source.find(oid);
    return bit >= 0 ? bit : (this.extraBits.get(oid) ?? -1);
  }
  private isIn(oid: Oid, set: Bits): boolean {
    const bit = this.bitOf(oid);
    return bit >= 0 && set.has(bit);
  }
  private bitFor(oid: Oid, type: ObjectType, path: BStr): number {
    const have = this.bitOf(oid);
    if (have >= 0) return have;
    const bit = this.index.source.count + this.extra.length;
    this.extra.push({ oid, type, hash: nameHash(path) });
    this.extraBits.set(oid, bit);
    return bit;
  }

  // ---- walking

  /** Everything that `roots` lead to. What `seen` has may be left out. */
  private reach(roots: readonly Oid[], seen: Bits | null, excluding: boolean): Bits {
    const { repo, index, stats } = this;
    const { odb } = repo;
    const base = new Bits(index.source.count);
    const known = (bit: number): boolean => base.has(bit) || (seen?.has(bit) ?? false);
    const starts: { oid: Oid; commit: boolean }[] = [];
    const commits: Oid[] = [];
    const tips = new Bits();
    const trees: Oid[] = [];
    const others: { oid: Oid; type: ObjectType }[] = [];
    for (const root of roots) {
      let oid = root;
      for (;;) {
        const bit = index.source.find(oid);
        const type = bit >= 0 ? index.typeOf(bit) : (odb.tryInfo(oid)?.type ?? null);
        if (type === null) {
          if (excluding) break;
          throw fatal(`bad object ${oid}`, "OBJECT_NOT_FOUND");
        }
        starts.push({ oid, commit: type === "commit" });
        if (type === "commit") {
          if (!excluding) commits.push(oid);
          if (bit >= 0) tips.set(bit);
          break;
        }
        others.push({ oid, type });
        if (type !== "tag") break;
        oid = parseTag(odb.read(oid, "tag").data, oid).object;
      }
    }
    const groups = new MergeGroups(index.merges, base, stats);
    groups.apply(tips);

    // Roots that have a bitmap first: they often cover the others.
    let rest: typeof starts = [];
    for (let i = starts.length - 1; i >= 0; i--) {
      const root = starts[i]!;
      if (this.isIn(root.oid, base)) continue;
      const bits = root.commit ? index.get(root.oid) : null;
      if (root.commit) stats[bits ? "bitmap/hits" : "bitmap/misses"]++;
      if (bits) base.or(bits);
      else rest.push(root);
    }
    if (rest.length) groups.apply();
    const waiting = rest.length;
    rest = rest.filter((r) => !this.isIn(r.oid, base));
    stats["bitmap/roots_with_bitmap"] += waiting - rest.length;
    stats["bitmap/roots_without_bitmap"] += rest.length;

    const queue = new CommitQueue();
    const visited = new Set<Oid>();
    const enter = (oid: Oid, child: Oid): void => {
      const bit = this.bitOf(oid);
      if (visited.has(oid) || (bit >= 0 && known(bit))) return;
      const n = excluding ? this.tryNode(oid) : repo.node(oid, child);
      if (!n) return;
      visited.add(oid);
      queue.push(n);
    };
    for (const { oid, commit } of rest) if (commit) enter(oid, oid);
    for (let n = queue.pop(); n; n = queue.pop()) {
      const bit = this.bitFor(n.oid, "commit", "");
      // What came in since may have it.
      if (known(bit)) continue;
      const bits = index.get(n.oid);
      stats[bits ? "bitmap/hits" : "bitmap/misses"]++;
      if (bits) {
        base.or(bits);
        continue;
      }
      base.set(bit);
      trees.push(n.tree);
      groups.applyWith(bit);
      for (const p of n.parents) enter(p, n.oid);
    }
    for (const oid of commits) this.named.set(this.bitOf(oid));
    for (const { oid, type } of others) {
      if (type !== "tree") base.set(this.bitFor(oid, type, ""));
      else this.addTree(oid, base, seen, excluding);
      if (!excluding) this.named.set(this.bitFor(oid, type, ""));
    }
    for (const t of trees) this.addTree(t, base, seen, excluding);
    return base;
  }
  private tryNode(oid: Oid): ReturnType<Repository["tryNode"]> {
    try {
      return this.repo.tryNode(oid);
    } catch (e) {
      if (e instanceof GitError) return null;
      throw e;
    }
  }

  private addTree(root: Oid, base: Bits, seen: Bits | null, excluding: boolean): void {
    const { repo } = this;
    const { odb, algo } = repo;
    const known = (bit: number): boolean => base.has(bit) || (seen?.has(bit) ?? false);
    const go = (oid: Oid, path: BStr): void => {
      const have = this.bitOf(oid);
      if (have >= 0 && known(have)) return;
      const got = excluding ? odb.tryRead(oid) : odb.read(oid, "tree");
      if (!got || got.type !== "tree") return;
      base.set(this.bitFor(oid, "tree", path));
      const lead = path === "" ? "" : path + "/";
      eachTreeEntry(got.data, algo, oid, (type, child, from, to) => {
        if (type === "commit") return;
        const bit = this.bitOf(child);
        if (bit >= 0 && known(bit)) return;
        const name = lead + bin(got.data, from, to);
        if (type === "tree") go(child, name);
        else base.set(this.bitFor(child, "blob", name));
      });
    };
    go(root, "");
  }

  // ---- filters

  private applyFilter(f: FilterSpec): void {
    const { found } = this;
    const keep = this.query.filterProvided ? null : this.named;
    const drop = (type: ObjectType, only?: (bit: number) => boolean): void => {
      const bits = this.ofType(type).and(found);
      if (keep) bits.andNot(keep);
      if (!only) found.andNot(bits);
      else for (const bit of bits) if (only(bit)) found.unset(bit);
    };
    if (f.kind === "combine") {
      for (const p of f.parts) this.applyFilter(p);
    } else if (f.kind === "blob:none") drop("blob");
    else if (f.kind === "blob:limit") drop("blob", (bit) => this.sizeOf(bit) >= f.limit);
    else if (f.kind === "tree") {
      drop("tree");
      drop("blob");
    } else if (f.kind === "type") {
      for (const t of TYPE_ORDER) if (t !== f.type) drop(t);
    }
  }
  private sizeOf(bit: number): number {
    const { source } = this.index;
    if (bit >= source.count) return this.repo.odb.info(this.extra[bit - source.count]!.oid).size;
    const { pack, offset } = source.place(bit);
    return pack.typeAndSize(offset).size;
  }

  // ---- results

  /** All bits of a type, extra objects included; the caller may change it. */
  private ofType(type: ObjectType): Bits {
    const bits = this.index.ofType(type).clone();
    this.extra.forEach((o, i) => o.type === type && bits.set(this.index.source.count + i));
    return bits;
  }
  count(type: ObjectType): number {
    return this.found.count(this.ofType(type));
  }
  /** Commits first, then trees, blobs and tags, then the objects without a bit in the index. */
  *objects(types: readonly ObjectType[] = TYPE_ORDER): Generator<{ oid: Oid; type: ObjectType; hash: number; bit: number }> {
    const { index, found, extra } = this;
    const { source } = index;
    for (const type of TYPE_ORDER) {
      if (!types.includes(type)) continue;
      for (const bit of index.ofType(type).clone().and(found)) yield { oid: source.oid(bit), type, hash: index.nameHash(bit), bit };
    }
    for (let i = 0; i < extra.length; i++) {
      const bit = source.count + i;
      const o = extra[i]!;
      if (found.has(bit) && types.includes(o.type)) yield { ...o, bit };
    }
  }
}

/** What is on both sides is excluded, once for each time it was given. */
function settle(query: BitmapQuery, exclude: readonly Oid[]): BitmapQuery {
  const not = new Set(exclude);
  const include: Oid[] = [];
  const both = new Map<Oid, Oid[]>();
  for (const oid of query.include) {
    if (!not.has(oid)) include.push(oid);
    else both.set(oid, [...(both.get(oid) ?? []), oid]);
  }
  if (both.size === 0) return query;
  const all = exclude.flatMap((oid) => {
    const more = both.get(oid) ?? [];
    both.delete(oid);
    return [oid, ...more];
  });
  return { ...query, include, exclude: all };
}

/** The groups of commits that share a bitmap, while the objects of `base` are collected. */
class MergeGroups {
  private left: PseudoMerge[];

  constructor(
    all: readonly PseudoMerge[],
    private readonly base: Bits,
    private readonly stats: { pseudo_merges_satisfied: number; pseudo_merges_cascades: number },
  ) {
    this.left = all.filter((m) => !m.commits.isEmpty());
  }

  /** Add all groups whose commits are in the base or among `more`, until nothing new comes in. */
  apply(more?: Bits): void {
    let any = false;
    for (;;) {
      const have = more ? this.base.clone().or(more) : this.base;
      const ready = this.left.filter((m) => m.commits.within(have));
      if (ready.length === 0) break;
      any = true;
      for (const m of ready) this.add(m);
    }
    if (any) this.stats.pseudo_merges_cascades++;
  }
  /** Add the groups that the commit with this bit completes. */
  applyWith(bit: number): void {
    for (const m of this.left) if (m.commits.has(bit) && m.commits.within(this.base)) this.add(m);
  }
  private add(m: PseudoMerge): void {
    this.base.or(m.objects);
    this.stats.pseudo_merges_satisfied++;
    this.left = this.left.filter((x) => x !== m);
  }
}
