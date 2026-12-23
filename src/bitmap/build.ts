import type { ObjectType, Oid } from "../objects/hash.js";
import { sealed } from "../packs/index-file.js";
import { Progress } from "../util/progress.js";
import type { CommitNode, Repository } from "../repository.js";
import { alloc, fromHex, putU16, putU32, putU64 } from "../util/bytes.js";
import { Bits } from "./bits.js";
import { ewahSize, packBits, writeEwah, type Ewah } from "./ewah.js";
import { FULL_DAG, HASH_CACHE, LOOKUP_TABLE, PSEUDO_MERGES, TYPE_ORDER } from "./file.js";
import type { BitmapIndex } from "./open.js";
import { encodeMerges, mergeSettings, PseudoMergePlan, type NewMerge } from "./pseudo-merge.js";
import { ReachBuilder } from "./reach.js";
import { selectCommits, WINDOW } from "./select.js";
import type { BitSource } from "./source.js";

/** How far back to look for a similar bitmap. */
const XOR_WINDOW = 10;

export interface BitmapWriteOptions {
  source: BitSource;
  /** Checksum of the pack or index it belongs to. */
  checksum: Oid;
  /** Bits below this one are in the files of lower layers. */
  first?: number;
  /** Commits that may get a bitmap. */
  candidates: readonly Oid[];
  /** Commits that are to get one; those at the refs of `pack.preferBitmapTips` by default. */
  preferred?: ReadonlySet<Oid>;
  /** Bitmaps to take over. */
  previous?: BitmapIndex | null;
  /** Hash of the name of each object, kept to find deltas later. */
  hash?: ((bit: number) => number) | null;
  lookupTable?: boolean;
  progress?: boolean;
}

interface Entry {
  row: number;
  bits: Bits;
  span: number;
  packed: Ewah;
  /** How many entries back the one it differs from is; 0 for none. */
  back: number;
}

/** The contents of a .bitmap file. Throws NotClosed when an object needed is not in the source. */
export function buildBitmaps(repo: Repository, o: BitmapWriteOptions): Uint8Array {
  const { ctx } = repo;
  const { source, first = 0 } = o;
  const { trace } = ctx;
  const settings = mergeSettings(repo);
  const nodes = o.candidates.map((oid) => repo.node(oid));
  const tips = o.preferred ?? preferredTips(repo);
  const search = o.progress && nodes.length >= WINDOW ? new Progress(ctx, "Selecting bitmap commits", 0) : null;
  const selected = selectCommits(nodes, (oid) => tips.has(oid), (n) => search?.update(n));
  search?.stop();

  const chosen = new Set(selected.map((c) => c.oid));
  const plan = PseudoMergePlan.make(repo, settings, source, (oid) => chosen.has(oid));
  if (o.progress && plan) {
    const total = settings.length;
    const p = new Progress(ctx, "Selecting pseudo-merge commits", total);
    for (let i = 1; i <= total; i++) p.update(i);
    p.stop();
  }
  const old = o.previous ?? null;
  const moved = mover(old, source);
  const earlier = takeOver(old, moved);
  let bar: Progress | null = null;
  let done = 0;
  const step = (): void => {
    if (o.progress) (bar ??= new Progress(ctx, "Building bitmaps", selected.length + (plan?.count ?? 0))).update(++done);
  };
  const reach = new ReachBuilder(repo, source, earlier, step);
  trace.enter("pack-bitmap-write", "building_bitmaps_total");
  reach.build(selected);
  const groups = plan?.build(reach, old, moved, step) ?? null;
  const entries = compress(source, selected, reach.built);
  trace.leave("pack-bitmap-write", "building_bitmaps_total");
  (bar as Progress | null)?.stop();
  const { stats } = reach;
  for (const [k, v] of Object.entries({
    num_selected_commits: stats.selected,
    num_maximal_commits: stats.maximal,
    building_bitmaps_reused: stats.reused,
    building_bitmaps_pseudo_merge_reused: groups?.reused ?? 0,
    fill_bitmap_commit_calls_nr: stats.maximal,
    fill_bitmap_commit_found_ancestor_nr: stats.ancestors,
  })) {
    trace.data("pack-bitmap-write", k, v);
  }
  return encode(repo, o, first, entries, groups?.merges ?? null);
}

/** Commits at refs that are named in the configuration. */
export function preferredTips(repo: Repository): Set<Oid> {
  const out = new Set<Oid>();
  for (const e of repo.config.all("pack.preferbitmaptips")) {
    if (e.value === null) {
      repo.ctx.error(`missing value for '${e.key}'`);
      continue;
    }
    const prefix = e.value;
    const dir = prefix.endsWith("/") ? prefix : prefix + "/";
    for (const r of repo.refs.list()) {
      if (!r.oid) continue;
      if (r.name === prefix || r.name.startsWith(dir)) {
        const commit = repo.peelTo(r.oid, "commit");
        if (commit) out.add(commit);
      }
    }
  }
  return out;
}

/** Moves bits from the objects of `index` to those of `source`; null when one is not there. */
function mover(index: BitmapIndex | null, source: BitSource): (bits: Bits) => Bits | null {
  let to: Int32Array | null = null;
  return (bits) => {
    if (!index) return null;
    if (!to) {
      to = new Int32Array(index.source.count);
      for (let i = 0; i < to.length; i++) to[i] = source.find(index.source.oid(i));
    }
    const out = new Bits(source.count);
    for (const i of bits) {
      const bit = to[i]!;
      if (bit < 0) return null;
      out.set(bit);
    }
    return out;
  };
}

/** Bitmaps made for an earlier pack. */
function takeOver(index: BitmapIndex | null, moved: (bits: Bits) => Bits | null): (oid: Oid) => Bits | null {
  if (!index) return () => null;
  const seen = new Map<Oid, Bits | null>();
  return (oid) => {
    let bits = seen.get(oid);
    if (bits !== undefined) return bits;
    const old = index.get(oid);
    seen.set(oid, (bits = old && moved(old)));
    return bits;
  };
}

/** The oldest first, each as the difference to an earlier one if that is shorter. */
function compress(source: BitSource, selected: readonly CommitNode[], built: ReadonlyMap<Oid, Bits>): Entry[] {
  const out: Entry[] = [];
  for (const c of [...selected].reverse()) {
    const bits = built.get(c.oid)!;
    const plain = packBits(bits);
    let packed = plain;
    let back = 0;
    for (let k = 1; k <= XOR_WINDOW && k <= out.length; k++) {
      const other = out[out.length - k]!;
      const tried = packBits(bits.clone().xor(other.bits), Math.max(plain.bits, other.span));
      if (tried.words.length < packed.words.length) [packed, back] = [tried, k];
    }
    out.push({ row: source.row(source.find(c.oid)), bits, span: plain.bits, packed, back });
  }
  return out;
}
function encode(repo: Repository, o: BitmapWriteOptions, first: number, entries: readonly Entry[], merges: readonly NewMerge[] | null): Uint8Array {
  const { algo, ctx } = repo;
  const { source } = o;
  const header = alloc(12 + algo.rawsz);
  putU32(header, 0, 0x4249544d);
  putU16(header, 4, 1);
  putU16(header, 6, FULL_DAG | (o.hash ? HASH_CACHE : 0) | (o.lookupTable ? LOOKUP_TABLE : 0) | (merges ? PSEUDO_MERGES : 0));
  putU32(header, 8, entries.length);
  fromHex(o.checksum, header, 12);
  const parts: Uint8Array[] = [header];
  let at = header.length;
  const add = (b: Uint8Array): void => {
    parts.push(b);
    at += b.length;
  };

  const types = Object.fromEntries(TYPE_ORDER.map((t) => [t, new Bits(source.count)])) as Record<ObjectType, Bits>;
  for (let bit = first; bit < source.count; bit++) types[source.type(bit)].set(bit);
  for (const t of TYPE_ORDER) {
    const e = packBits(types[t]);
    e.bits = types[t].last() + 1;
    const b = alloc(ewahSize(e));
    writeEwah(e, b, 0);
    add(b);
  }

  const offsets: number[] = [];
  for (const e of entries) {
    offsets.push(at);
    const b = alloc(6 + ewahSize(e.packed));
    putU32(b, 0, e.row);
    b[4] = e.back;
    b[5] = 0;
    writeEwah(e.packed, b, 6);
    add(b);
  }
  if (merges) for (const b of encodeMerges(merges, at)) add(b);
  if (o.lookupTable) {
    ctx.trace.enter("pack-bitmap-write", "writing_lookup_table");
    add(lookupTable(entries, offsets));
    ctx.trace.leave("pack-bitmap-write", "writing_lookup_table");
  }
  if (o.hash) {
    const b = alloc((source.count - first) * 4);
    for (let bit = first; bit < source.count; bit++) putU32(b, (source.row(bit) - first) * 4, o.hash(bit));
    add(b);
  }
  return sealed(ctx.platform, algo, parts);
}

/** Entries by row, with where each is and which row it differs from. */
function lookupTable(entries: readonly Entry[], offsets: readonly number[]): Uint8Array {
  const order = entries.map((_, i) => i).sort((a, b) => entries[a]!.row - entries[b]!.row);
  const place = new Map(order.map((i, n) => [i, n]));
  const out = alloc(entries.length * 16);
  order.forEach((i, n) => {
    const e = entries[i]!;
    putU32(out, n * 16, e.row);
    putU64(out, n * 16 + 4, offsets[i]!);
    putU32(out, n * 16 + 12, e.back === 0 ? 0xffffffff : place.get(i - e.back)!);
  });
  return out;
}
