import type { BitSource } from "../bitmap/source.js";
import type { Oid } from "../objects/hash.js";
import { layerFile, MIDX_CHAIN, MIDX_DIR, MIDX_FILE, MultiPackIndex, openMidx } from "../objects/midx.js";
import { PackIndex } from "../objects/pack.js";
import type { Repository } from "../repository.js";
import { putU32, putU64, toHex, u32, unbin, type BStr } from "../util/bytes.js";
import { layChunks } from "../util/chunks.js";
import { fatal, GitError, isErrno } from "../util/errors.js";
import { exists, mkdirs, readDirOrEmpty, removeFile } from "../util/fsutil.js";
import { LockFile } from "../util/lock.js";
import { Progress } from "../util/progress.js";
import { createTemp, encodeReverse, fanout, installFile, sealed, trailer } from "./index-file.js";
import { midxBitmaps, sourceBelow } from "./midx-bitmap.js";

/** Writing the index over the packs of one directory. */

export interface MidxWriteOptions {
  /** The object directory; ours by default. */
  objectDir?: BStr;
  /** Only these packs, by the names of their .idx files. */
  only?: readonly BStr[];
  /** Packs to leave out. */
  drop?: ReadonlySet<BStr>;
  /** This pack's copy of an object wins. */
  preferred?: BStr | null;
  bitmap?: boolean;
  /** With `bitmap`: a file with the tips of refs to use in place of the present ones. */
  refsSnapshot?: BStr | null;
  /** Add a layer to the chain instead of writing one index for all. */
  incremental?: boolean;
  /** With `incremental`: leave the chain file alone. */
  keepChain?: boolean;
  /** The layer to build on, null for none; the top of the chain by default. */
  base?: Oid | null;
  /** Put these adjacent layers into one, in place of writing what is new. */
  compact?: { from: MultiPackIndex; to: MultiPackIndex };
  progress?: boolean;
}

/** Something to take objects from: a pack's own index, or what an older index says of a pack. */
interface Source {
  count: number;
  raw(i: number): Uint8Array;
  offset(i: number): number;
  /** Which member it is about; -1 leaves the entry out. */
  member(i: number): number;
  /** Higher wins. */
  rank: number;
}

interface Member {
  name: BStr;
  index: PackIndex | null;
  mtime: number;
  /** All that an older index over many packs says is still right. */
  known: boolean;
}

/** The chosen copy of every object, in name order. */
export interface Selection {
  members: readonly BStr[];
  /** Number of objects. */
  count: number;
  names: Uint8Array;
  pack: Uint32Array;
  offset: Float64Array;
  /** Rows by pack and offset, the preferred pack first. */
  order: Uint32Array | null;
  preferred: number;
}

export interface MidxResult {
  status: number;
  /** Checksum of what was written, when anything was. */
  checksum: Oid | null;
}

/** `name` may be that of the .idx or of the .pack file. */
const names = (index: BStr, name: BStr): boolean => index === name || name === index.replace(/\.idx$/, ".pack");

export function writeMidx(repo: Repository, o: MidxWriteOptions = {}): MidxResult {
  const dir = `${o.objectDir ?? repo.objectDir}/pack`;
  const old = usableMidx(repo, dir);
  try {
    return new MidxWriter(repo, dir, old, o).run();
  } finally {
    old?.close();
    repo.odb.refresh();
  }
}

/** The present index, unless its checksum is wrong. */
function usableMidx(repo: Repository, dir: BStr): MultiPackIndex | null {
  const old = openMidx(repo.odb, dir);
  if (!old || old.layers().every((l) => trailer(repo.ctx.platform, repo.algo, l.file.slice(0, l.file.size)).ok)) return old;
  repo.ctx.warning("ignoring existing multi-pack-index; checksum mismatch");
  old.close();
  return null;
}

class MidxWriter {
  constructor(
    readonly repo: Repository,
    readonly dir: BStr,
    readonly old: MultiPackIndex | null,
    readonly o: MidxWriteOptions,
  ) {}

  run(): MidxResult {
    const { repo, o, old, dir } = this;
    const { ctx } = repo;
    const none: MidxResult = { status: 0, checksum: null };
    const version = this.version();
    const base = this.findBase();
    if (base === undefined) return { status: -1, checksum: null };
    const taken = new Set(base?.layers().flatMap((l) => l.packs));
    const members = this.members(taken);
    if (members === null) return { status: -1, checksum: null };
    const preferred = this.preferredOf(members);
    if (this.upToDate(members, version)) {
      if (!o.bitmap) this.sweep(dir, new Set());
      return none;
    }
    if (!o.incremental && members.length === 0) {
      ctx.error("no pack files to index.");
      return { status: -1, checksum: null };
    }
    // The present chain has to be complete, even when the new layer goes elsewhere.
    if (o.bitmap && o.incremental && old && !sourceBelow(repo, old)) return { status: -1, checksum: null };
    const below = o.bitmap && base ? sourceBelow(repo, base) : null;
    if (o.incremental) mkdirs(ctx.fs, `${dir}/${MIDX_DIR}`, (d) => repo.adjustShared(d, true));
    // Whoever asks to leave the chain alone takes care of its lock.
    const lock = o.keepChain ? null : LockFile.take(ctx, `${dir}/${o.incremental ? MIDX_CHAIN : MIDX_FILE}`, { shown: repo.odb.shown(`${dir}/${o.incremental ? MIDX_CHAIN : MIDX_FILE}`) });
    try {
      const picked = this.select(members, preferred, base);
      if (picked.count === 0) return none;
      const data = this.encode(picked, version, base);
      const checksum = toHex(data, data.length - repo.algo.rawsz);
      if (o.bitmap && !this.addBitmaps(picked, checksum, below)) return { status: -1, checksum: null };
      if (o.incremental || !lock) this.addLayer(lock, data, checksum, base);
      else {
        lock.write(data);
        if (repo.fsyncs("pack-metadata")) lock.sync();
        lock.closeFile();
        repo.adjustShared(lock.lockPath, false);
        lock.commit();
        this.sweep(dir, new Set([checksum]));
        this.sweep(`${dir}/${MIDX_DIR}`, new Set());
        removeFile(ctx.fs, `${dir}/${MIDX_CHAIN}`);
      }
      return { status: 0, checksum };
    } finally {
      lock?.rollback();
      for (const m of members) m.index?.close();
    }
  }

  /** Write the bitmaps, which come before the index they belong to. False when there cannot be any. */
  private addBitmaps(picked: Selection, checksum: Oid, below: BitSource | null): boolean {
    const { repo, dir, o } = this;
    const { ctx } = repo;
    const data = midxBitmaps(repo, dir, picked, checksum, below, { refsSnapshot: o.refsSnapshot, hashCache: !o.compact, progress: o.progress });
    if (!data) return false;
    const place = { ctx, repo };
    const path = `${dir}/${o.incremental ? MIDX_DIR + "/" : ""}multi-pack-index-${checksum}`;
    if (ctx.envBool("GIT_TEST_MIDX_WRITE_REV", false)) {
      const first = below?.count ?? 0;
      const order = picked.order!.map((row) => row + first);
      installFile(place, path + ".rev", encodeReverse(ctx.platform, repo.algo, order, checksum), "tmp_rev_");
    }
    installFile(place, path + ".bitmap", data, "tmp_bitmap_");
    return true;
  }

  private version(): number {
    const v = this.repo.config.int("midx.version") ?? (this.o.compact ? 2 : 1);
    if (v !== 1 && v !== 2) throw fatal(`unknown MIDX version: ${v}`, "CONFIG_INVALID");
    if (v === 1 && this.o.compact) throw fatal("cannot perform MIDX compaction with v1 format", "INVALID_ARGUMENT");
    return v;
  }

  /** The layer the new one goes on top of; undefined, after a complaint, when there is no such thing. */
  private findBase(): MultiPackIndex | null | undefined {
    const { o, old } = this;
    if (!o.incremental || o.base === null) return null;
    const below = o.compact ? o.compact.from.base : old;
    if (o.base === undefined) return below;
    const hit = below?.layers().find((l) => l.checksum === o.base);
    if (!hit) this.repo.ctx.error(`could not find base MIDX '${o.base}'`);
    return hit;
  }

  /** The packs to index; null, after a complaint, when one cannot be read. */
  private members(taken: ReadonlySet<BStr>): Member[] | null {
    const { repo, o, old, dir } = this;
    const { ctx, odb } = repo;
    if (o.compact) return this.merged();
    const out: Member[] = [];
    const known = new Set(o.incremental ? [] : old?.layers().flatMap((l) => l.packs));
    const wanted = o.only && new Set(o.only);
    const bar = o.progress ? Progress.delayed(ctx, "Adding packfiles to multi-pack-index", 0) : null;
    const add = (name: BStr, isKnown: boolean): boolean => {
      if (o.drop?.has(name) || (wanted && !wanted.has(name))) return true;
      const path = `${dir}/${name}`;
      const st = name.endsWith(".idx") ? ctx.fs.stat(path.slice(0, -4) + ".pack") : null;
      if (!st) return false;
      out.push({ name, index: null, mtime: st.mtimeSec, known: isKnown });
      return true;
    };
    let i = 0;
    for (const name of known) if (!add(name, true)) {
      ctx.error(`could not load pack ${[...known].indexOf(name)}`);
      return null;
    }
    for (const e of readDirOrEmpty(ctx.fs, dir)) {
      if (!e.name.endsWith(".idx")) continue;
      bar?.update(++i);
      if (known.has(e.name) || taken.has(e.name)) continue;
      add(e.name, false);
    }
    bar?.stop();
    // An older index says nothing about other copies of what it had in a pack that is left out now.
    if (wanted && [...known].some((name) => !wanted.has(name))) for (const m of out) m.known = false;
    out.sort((a, b) => (a.name < b.name ? -1 : 1));
    return out.filter((m) => {
      if (m.known) return true;
      try {
        m.index = new PackIndex(ctx.fs, `${dir}/${m.name}`, repo.algo, odb.shown(`${dir}/${m.name}`));
        return true;
      } catch (e) {
        if (!(e instanceof GitError)) throw e;
        ctx.error(e.message);
        ctx.warning(`failed to open pack-index '${odb.shown(`${dir}/${m.name}`)}'`);
        return false;
      }
    });
  }

  /** The packs of the layers to compact, in the order the chain has them. */
  private merged(): Member[] {
    const { from, to } = this.o.compact!;
    const layers = to.layers();
    return layers.slice(layers.indexOf(from)).flatMap((l) => l.packs.map((name): Member => ({ name, index: null, mtime: 0, known: true })));
  }

  private preferredOf(members: readonly Member[]): number {
    const { o, repo, dir } = this;
    if (o.preferred) {
      const i = members.findIndex((m) => names(m.name, o.preferred!));
      if (i < 0) repo.ctx.warning(`unknown preferred pack: '${o.preferred}'`);
      else {
        this.openIndex(members[i]!);
        if (members[i]!.index!.count === 0) throw fatal(`cannot select preferred pack ${repo.odb.shown(`${dir}/${members[i]!.name.replace(/\.idx$/, ".pack")}`)} with no objects`);
        return i;
      }
    }
    if (!o.bitmap || o.compact) return -1;
    let best = -1;
    members.forEach((m, i) => {
      this.openIndex(m);
      if (m.index!.count > 0 && (best < 0 || m.mtime < members[best]!.mtime)) best = i;
    });
    return best;
  }
  private openIndex(m: Member): void {
    m.index ??= new PackIndex(this.repo.ctx.fs, `${this.dir}/${m.name}`, this.repo.algo, this.repo.odb.shown(`${this.dir}/${m.name}`));
  }

  private upToDate(members: readonly Member[], version: number): boolean {
    const { old, o, repo } = this;
    if (o.incremental || o.compact || !old || old.path !== `${this.dir}/${MIDX_FILE}` || old.version !== version) return false;
    if (old.packs.length !== members.length || !members.every((m, i) => m.name === old.packs[i])) return false;
    return !o.bitmap || exists(repo.ctx.fs, `${this.dir}/multi-pack-index-${old.checksum}.bitmap`);
  }

  /** Decide which pack's copy of each object counts. */
  private select(members: readonly Member[], preferred: number, base: MultiPackIndex | null): Selection {
    const { repo, o, old } = this;
    const { rawsz } = repo.algo;
    const numbers = new Map(members.map((m, i) => [m.name, i]));
    const sources: Source[] = [];
    const layers = o.compact ? o.compact.to.layers() : (old?.layers() ?? []);
    const used = o.compact ? layers.slice(layers.indexOf(o.compact.from)) : o.incremental || !members.some((m) => m.known) ? [] : layers;
    for (const l of used) {
      const ids = l.packs.map((p) => numbers.get(p) ?? -1);
      sources.push({
        count: l.count,
        raw: (i) => l.rawAt(i),
        offset: (i) => l.offsetAt(i),
        member: (i) => {
          const { pack } = l.entryAt(i);
          return ids[pack]!;
        },
        rank: 0,
      });
    }
    // Newer packs win, then those with the lower number.
    const fresh = members.map((m, id) => ({ m, id })).filter(({ m, id }) => !m.known || id === preferred);
    fresh.sort((a, b) => a.m.mtime - b.m.mtime || b.id - a.id);
    fresh.forEach(({ m, id }, k) => {
      const ix = m.index!;
      sources.push({ count: ix.count, raw: (i) => ix.rawOidAt(i), offset: (i) => ix.offsetAt(i), member: () => id, rank: id === preferred ? Infinity : k + 1 });
    });
    const rows = merge(sources, rawsz, base ? (raw) => base.find(toHex(raw)) !== null : null);
    const picked: Selection = { members: members.map((m) => m.name), ...rows, order: null, preferred };
    if (o.bitmap) picked.order = pseudoPackOrder(picked);
    return picked;
  }

  private encode(s: Selection, version: number, base: MultiPackIndex | null): Uint8Array {
    const { repo, o } = this;
    const { platform } = repo.ctx;
    const { rawsz, version: hash } = repo.algo;
    const n = s.count;
    const header = new Uint8Array(12);
    header.set(unbin("MIDX"));
    header[4] = version;
    header[5] = hash;
    putU32(header, 8, s.members.length);
    let text = s.members.map((m) => m + "\0").join("");
    while (text.length % 4 !== 0) text += "\0";
    const wide = s.offset.some((v) => v > 0xffffffff);
    const offsets = new Uint8Array(n * 8);
    const large: number[] = [];
    for (let i = 0; i < n; i++) {
      const off = s.offset[i]!;
      putU32(offsets, i * 8, s.pack[i]!);
      if (wide && off >= 0x80000000) {
        putU32(offsets, i * 8 + 4, 0x80000000 + large.length);
        large.push(off);
      } else putU32(offsets, i * 8 + 4, off);
    }
    const chunks = [
      { name: "PNAM", data: unbin(text) },
      { name: "OIDF", data: fanout(n, (i) => s.names[i * rawsz]!) },
      { name: "OIDL", data: s.names },
      { name: "OOFF", data: offsets },
    ];
    if (wide) {
      const b = new Uint8Array(large.length * 8);
      large.forEach((v, i) => putU64(b, i * 8, v));
      chunks.push({ name: "LOFF", data: b });
    }
    if (o.bitmap && s.order) {
      const below = base?.total ?? 0;
      const order = new Uint8Array(n * 4);
      s.order.forEach((row, i) => putU32(order, i * 4, below + row));
      const spans = new Uint8Array(s.members.length * 8);
      const first = new Map<number, number>();
      const counts = new Uint32Array(s.members.length);
      s.order.forEach((row, i) => {
        const p = s.pack[row]!;
        if (!first.has(p)) first.set(p, below + i);
        counts[p]!++;
      });
      counts.forEach((c, p) => {
        putU32(spans, p * 8, first.get(p) ?? 0);
        putU32(spans, p * 8 + 4, c);
      });
      chunks.push({ name: "RIDX", data: order }, { name: "BTMP", data: spans });
    }
    header[6] = chunks.length;
    return sealed(platform, repo.algo, [header, ...layChunks(header.length, chunks)]);
  }

  // ---- chains

  private addLayer(lock: LockFile | null, data: Uint8Array, checksum: Oid, base: MultiPackIndex | null): void {
    const { repo, dir, old, o } = this;
    const { fs } = repo.ctx;
    const place = { ctx: repo.ctx, repo };
    const { fd, path: tmp } = createTemp(place, `${dir}/${MIDX_DIR}`, "tmp_midx_", 0o444);
    fs.write(fd, data);
    if (repo.fsyncs("pack-metadata")) fs.fsync(fd);
    fs.close(fd);
    repo.adjustShared(tmp, false);
    fs.rename(tmp, `${dir}/${layerFile(checksum)}`);
    if (!lock) return;
    if (old && old.path === `${dir}/${MIDX_FILE}`) this.relink(old.checksum);
    const above = o.compact ? this.layersAbove(o.compact.to) : [];
    const chain = [...(base?.layers() ?? []).map((l) => l.checksum), checksum, ...above];
    lock.write(chain.map((c) => c + "\n").join(""));
    lock.closeFile();
    repo.adjustShared(lock.lockPath, false);
    lock.commit();
    this.sweep(`${dir}/${MIDX_DIR}`, new Set(chain));
    removeFile(fs, `${dir}/${MIDX_FILE}`);
    this.sweep(dir, new Set());
  }
  private layersAbove(l: MultiPackIndex): Oid[] {
    const all = this.old?.layers() ?? [];
    return all.slice(all.findIndex((x) => x.checksum === l.checksum) + 1).map((x) => x.checksum);
  }

  /** The index for all packs becomes the lowest layer of a chain. */
  private relink(checksum: Oid): void {
    const { fs } = this.repo.ctx;
    const to = `${this.dir}/${MIDX_DIR}/multi-pack-index-${checksum}`;
    const link = (from: BStr, target: BStr): void => {
      try {
        fs.link(from, target);
      } catch (e) {
        if (!isErrno(e, "ENOENT") && !isErrno(e, "EEXIST")) throw e;
      }
    };
    link(`${this.dir}/${MIDX_FILE}`, `${to}.midx`);
    for (const ext of ["bitmap", "rev"]) link(`${this.dir}/multi-pack-index-${checksum}.${ext}`, `${to}.${ext}`);
  }

  /** Remove files that belong to indexes that are gone. */
  private sweep(dir: BStr, keep: ReadonlySet<Oid>): void {
    const { fs } = this.repo.ctx;
    for (const { name } of readDirOrEmpty(fs, dir)) {
      const m = /^multi-pack-index-([0-9a-z]+)\.(midx|bitmap|rev)$/.exec(name);
      if (m && !keep.has(m[1]!)) removeFile(fs, `${dir}/${name}`);
    }
  }
}

/** One row per object, from the source of the highest rank. */
function merge(sources: readonly Source[], rawsz: number, skip: ((raw: Uint8Array) => boolean) | null): { count: number; names: Uint8Array; pack: Uint32Array; offset: Float64Array } {
  const total = sources.reduce((n, s) => n + s.count, 0);
  const raws = new Uint8Array(total * rawsz);
  const from = new Uint32Array(total);
  const at = new Uint32Array(total);
  const key = new Float64Array(total);
  let n = 0;
  sources.forEach((s, k) => {
    for (let i = 0; i < s.count; i++) {
      if (s.member(i) < 0) continue;
      raws.set(s.raw(i), n * rawsz);
      key[n] = u32(raws, n * rawsz) * 0x200000 + (u32(raws, n * rawsz + 4) >>> 11);
      from[n] = k;
      at[n++] = i;
    }
  });
  const compare = (a: number, b: number): number => {
    for (let i = 6; i < rawsz; i++) {
      const d = raws[a * rawsz + i]! - raws[b * rawsz + i]!;
      if (d !== 0) return d;
    }
    return 0;
  };
  const rows = new Uint32Array(n);
  for (let i = 0; i < n; i++) rows[i] = i;
  rows.sort((a, b) => key[a]! - key[b]! || compare(a, b) || sources[from[b]!]!.rank - sources[from[a]!]!.rank);
  const kept: number[] = [];
  let last = -1;
  for (const r of rows) {
    if (last >= 0 && key[last] === key[r] && compare(last, r) === 0) continue;
    last = r;
    if (!skip?.(raws.subarray(r * rawsz, (r + 1) * rawsz))) kept.push(r);
  }
  const out = { count: kept.length, names: new Uint8Array(kept.length * rawsz), pack: new Uint32Array(kept.length), offset: new Float64Array(kept.length) };
  kept.forEach((r, i) => {
    const s = sources[from[r]!]!;
    out.names.set(raws.subarray(r * rawsz, (r + 1) * rawsz), i * rawsz);
    out.pack[i] = s.member(at[r]!);
    out.offset[i] = s.offset(at[r]!);
  });
  return out;
}

function pseudoPackOrder(s: Selection): Uint32Array {
  const rows = new Uint32Array(s.count);
  for (let i = 0; i < s.count; i++) rows[i] = i;
  const place = (p: number): number => (p === s.preferred ? -1 : p);
  return rows.sort((a, b) => place(s.pack[a]!) - place(s.pack[b]!) || s.offset[a]! - s.offset[b]!);
}
