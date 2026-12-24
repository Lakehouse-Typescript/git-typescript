import type { FileSystem, Platform, Zlib } from "../platform/types.js";
import { bin, concat, toHex, unbin, type BStr } from "../util/bytes.js";
import { fatal, GitError, isErrno, isMissing, strerror } from "../util/errors.js";
import { mkdirs, readDirOrEmpty, removeFile } from "../util/fsutil.js";
import { join } from "../util/paths.js";
import { findAlternates } from "./alternates.js";
import { isObjectType, type HashAlgo, type ObjectType, type Oid, type RawObject } from "./hash.js";
import { openMidx, type MultiPackIndex } from "./midx.js";
import { BadEntry, BaseCache, Pack, type PackHome } from "./pack.js";

export interface ObjectInfo {
  type: ObjectType;
  size: number;
}

export interface FullObjectInfo extends ObjectInfo {
  diskSize: number;
  deltaBase: Oid;
  where: "loose" | "packed" | "cached";
  pack?: Pack;
  offset?: number;
}

export interface OdbOptions {
  /** zlib level for loose objects; git's default is 1. */
  looseLevel?: number;
  /** Makes a new loose object safe. `many`: more follow, and `hardenAll` comes in the end. */
  harden?: (fd: number, many: boolean) => void;
  hardenAll?: () => void;
  /** Permission fix-up for shared repositories. */
  adjust?: (path: BStr, isDirectory: boolean) => void;
  onError?: (message: string) => void;
  onWarning?: (message: string) => void;
  /** Use indexes over many packs; on by default. */
  multiPackIndex?: boolean;
  /** Where relative paths of extra alternates start. */
  cwd?: BStr;
  /** How messages show the object directory. */
  shownDir?: BStr;
  /** Fetches missing objects of a partial clone; true when something new may be available. */
  fetchMissing?: (oids: Oid[]) => boolean;
}

/** Room for the header of a loose object. */
export const MAX_HEADER = 32;

/** Splits "<type> <size>\0" off an inflated loose object. */
export function parseLooseHeader(b: Uint8Array): { type: BStr; size: number; at: number } | null {
  const nul = b.indexOf(0);
  if (nul < 0 || nul >= MAX_HEADER) return null;
  const m = /^([^ ]*) (0|[1-9]\d*)$/.exec(bin(b, 0, nul));
  if (!m) return null;
  return { type: m[1]!, size: Number(m[2]), at: nul + 1 };
}

function headerProblem(b: Uint8Array, oid: Oid): string {
  return b.subarray(0, MAX_HEADER).includes(0) ? `unable to parse ${oid} header` : `header for ${oid} too long, exceeds ${MAX_HEADER} bytes`;
}

const endsEarly = (e: unknown): boolean => (e as { code?: string }).code === "Z_BUF_ERROR";

export function inflateProblem(e: unknown): string {
  const { message } = e as Error;
  return message === "need dictionary" ? "inflate: needs dictionary" : `inflate: data stream error (${message})`;
}

/** One "objects" directory. */
class Store {
  packs: Pack[] | null = null;
  /** Those too that were given up since. */
  listed: Pack[] = [];
  /** Finds objects of many packs at once; undefined before the first look. */
  private midxFile: MultiPackIndex | null | undefined;
  private readonly looseDirs = new Map<string, Set<string>>();
  constructor(
    private readonly odb: ObjectDatabase,
    readonly dir: BStr,
    readonly local: boolean,
  ) {}

  loosePath(oid: Oid): BStr {
    return (this.local ? this.odb.aside.get(oid) : undefined) ?? `${this.dir}/${oid.slice(0, 2)}/${oid.slice(2)}`;
  }

  scan(): Pack[] {
    if (this.packs) return this.packs;
    return (this.packs = this.list([]));
  }

  get midx(): MultiPackIndex | null {
    if (this.midxFile === undefined) this.midxFile = this.odb.options.multiPackIndex === false ? null : openMidx(this.odb, this.dir + "/pack");
    return this.midxFile;
  }
  closeMidx(): void {
    this.midxFile?.close();
    this.midxFile = undefined;
  }

  /** The pack that the index over many packs names for an object. */
  viaMidx(oid: Oid): { pack: Pack | null; offset: number } | null {
    const hit = this.midx?.find(oid);
    if (!hit) return null;
    const { pack, offset } = hit.layer.entryAt(hit.i);
    const name = hit.layer.packs[pack]!;
    return { pack: this.scan().find((p) => p.indexName === name) ?? null, offset };
  }

  rescan(old: Pack[]): Pack[] {
    this.closeMidx();
    return this.list(old);
  }
  private list(old: Pack[]): Pack[] {
    const { platform } = this.odb;
    const covered = new Set(this.midx?.layers().flatMap((l) => l.packs));
    const known = new Map(old.map((p) => [p.idxPath, p]));
    const dir = this.dir + "/pack";
    const names = new Set(readDirOrEmpty(platform.fs, dir).map((e) => e.name));
    const out: Pack[] = [];
    for (const n of names) {
      if (!n.endsWith(".idx") || !names.has(n.slice(0, -4) + ".pack")) continue;
      const path = dir + "/" + n;
      const have = known.get(path);
      const st = have ? null : platform.fs.stat(path.slice(0, -4) + ".pack");
      const pack = have ?? (st && new Pack(this.odb, path, st.mtimeSec + st.mtimeNsec / 1e9, this.local));
      if (!pack) continue;
      pack.covered = covered.has(n);
      out.push(pack);
    }
    out.sort((a, b) => b.mtime - a.mtime || (a.idxPath < b.idxPath ? -1 : 1));
    this.listed = out;
    return out;
  }

  /** Names (without the directory part) under one of the 256 fan-out directories. */
  loose(two: string, fresh = false): Set<string> {
    let s = this.looseDirs.get(two);
    if (!s || fresh) {
      s = new Set();
      const want = this.odb.algo.hexsz - 2;
      for (const e of readDirOrEmpty(this.odb.platform.fs, `${this.dir}/${two}`)) {
        if (e.name.length === want && /^[0-9a-f]+$/.test(e.name)) s.add(e.name);
      }
      if (this.local) for (const oid of this.odb.aside.keys()) if (oid.startsWith(two)) s.add(oid.slice(2));
      this.looseDirs.set(two, s);
    }
    return s;
  }
  noteLoose(oid: Oid, there = true): void {
    this.looseDirs.get(oid.slice(0, 2))?.[there ? "add" : "delete"](oid.slice(2));
  }
  forgetLoose(): void {
    this.looseDirs.clear();
  }
}

export class ObjectDatabase implements PackHome {
  readonly cache = new BaseCache();
  private stores: Store[] | null = null;
  private lastPack: Pack | null = null;
  /** What was said about alternates already. */
  private readonly complaints = new Set<string>();
  /** Objects that exist only in this process, such as the empty tree. */
  private readonly virtual = new Map<Oid, RawObject>();
  /** Replacement map from refs/replace, installed by the repository. */
  replacements: (() => Map<Oid, Oid>) | null = null;
  /** Extra alternates, e.g. of a quarantine or from GIT_ALTERNATE_OBJECT_DIRECTORIES. */
  extraAlternates: BStr[] = [];
  options: OdbOptions;
  checkEntries = false;

  constructor(
    readonly platform: Platform,
    readonly dir: BStr,
    readonly algo: HashAlgo,
    options: OdbOptions = {},
  ) {
    this.options = options;
    this.virtual.set(algo.emptyTree, { type: "tree", data: new Uint8Array(0) });
  }

  get fs(): FileSystem {
    return this.platform.fs;
  }
  get zlib(): Zlib {
    return this.platform.zlib;
  }
  error(msg: string): void {
    this.options.onError?.(msg);
  }
  warning(msg: string): void {
    this.options.onWarning?.(msg);
  }
  shown(path: BStr): BStr {
    const { shownDir } = this.options;
    return shownDir !== undefined && (path === this.dir || path.startsWith(this.dir + "/")) ? shownDir + path.slice(this.dir.length) : path;
  }
  spare(oid: Oid): RawObject | null {
    if (!this.inPacks(oid) && !this.inLoose(oid)) return null;
    return this.tryRead(oid, false);
  }
  spareType(oid: Oid): ObjectType | null {
    return this.inPacks(oid) || this.inLoose(oid) ? (this.tryInfo(oid, false)?.type ?? null) : null;
  }

  // ---- stores and alternates

  private all(): Store[] {
    return (this.stores ??= this.openStores());
  }
  private openStores(old: readonly Store[] = []): Store[] {
    const known = new Map(old.map((s) => [s.dir, s]));
    const store = (dir: BStr, local: boolean): Store => known.get(dir) ?? new Store(this, dir, local);
    const { extraAlternates: extra, options } = this;
    const complain = (m: string): void => {
      if (!this.complaints.has(m)) this.error(m);
      this.complaints.add(m);
    };
    const others = findAlternates(this.fs, { own: this.dir, extra, cwd: options.cwd ?? "/" }, complain);
    return [store(this.dir, true), ...others.map((d) => store(d, false))];
  }

  /** Directories searched, ours first. */
  directories(): BStr[] {
    return this.all().map((s) => s.dir);
  }

  /** Pick up alternates, packs and loose objects that appeared since the last look. */
  refresh(): void {
    if (!this.stores) return;
    this.stores = this.openStores(this.stores);
    for (const s of this.stores) {
      if (s.packs) s.packs = s.rescan(s.packs);
      s.forgetLoose();
    }
    this.lastPack = null;
  }

  /** Forget everything, e.g. after alternates changed. */
  reset(): void {
    this.close();
    this.stores = null;
  }

  close(): void {
    for (const s of this.stores ?? []) {
      for (const p of s.packs ?? []) p.close();
      s.closeMidx();
    }
    this.lastPack = null;
  }

  /** The index over the packs of our own directory, or null. */
  get midx(): MultiPackIndex | null {
    return this.all()[0]!.midx;
  }
  /** The same for all directories that have one, ours first. */
  midxes(): MultiPackIndex[] {
    return this.all().flatMap((s) => s.midx ?? []);
  }

  /** All packs with a sound index, newest first, our own directory's before those of others. */
  packs(): Pack[] {
    return this.all().flatMap((s) => s.scan().filter((p) => this.usable(s, p)));
  }
  /** The same with those whose index is damaged. */
  listedPacks(): Pack[] {
    return this.all().flatMap((s) => (s.scan(), s.listed));
  }
  /** Complain about an index that cannot be read and forget its pack. */
  private usable(s: Store, pack: Pack): boolean {
    try {
      return pack.index.count >= 0;
    } catch (e) {
      if (!(e instanceof GitError) && !isMissing(e)) throw e;
      if (e instanceof GitError) this.error(e.message);
      if (pack.covered) this.error(`packfile ${this.shown(pack.packPath)} index unavailable`);
      s.packs = s.packs!.filter((p) => p !== pack);
      return false;
    }
  }

  // ---- lookup

  private inPacks(oid: Oid): { pack: Pack; offset: number } | null {
    const last = this.lastPack;
    if (last && !last.covered) {
      const offset = last.index.offset(oid);
      if (offset >= 0 && !last.bad.has(offset)) return { pack: last, offset };
    }
    for (const s of this.all()) {
      const hit = s.viaMidx(oid);
      if (hit?.pack && !hit.pack.bad.has(hit.offset) && this.usable(s, hit.pack) && hit.pack.usable()) {
        this.lastPack = hit.pack;
        return { pack: hit.pack, offset: hit.offset };
      }
      for (const pack of s.scan()) {
        // An index over many packs has all there is in them, but may be out of date about where.
        if (pack === last || (pack.covered && !hit) || !this.usable(s, pack)) continue;
        const offset = pack.index.offset(oid);
        if (offset >= 0 && !pack.bad.has(offset) && pack.usable()) {
          this.lastPack = pack;
          return { pack, offset };
        }
      }
    }
    return null;
  }

  findPacked(oid: Oid): { pack: Pack; offset: number } | null {
    return this.inPacks(oid);
  }

  /** Every packed copy, our own ones first. */
  *packedCopies(oid: Oid): Generator<{ pack: Pack; offset: number }> {
    for (const pack of this.packs()) {
      const offset = pack.index.offset(oid);
      if (offset >= 0) yield { pack, offset };
    }
  }
  /** Loose copies, with whether they are our own. */
  *looseCopies(oid: Oid): Generator<{ path: BStr; local: boolean }> {
    for (const s of this.all()) {
      const path = s.loosePath(oid);
      if (this.platform.fs.lstat(path)) yield { path, local: s.local };
    }
  }

  private inLoose(oid: Oid): BStr | null {
    for (const s of this.all()) {
      const p = s.loosePath(oid);
      if (this.platform.fs.lstat(p)) return p;
    }
    return null;
  }

  loosePath(oid: Oid): BStr {
    return this.all()[0]!.loosePath(oid);
  }

  findLoose(oid: Oid): BStr | null {
    return this.inLoose(oid);
  }

  /** Follow refs/replace, as every ordinary reader does. */
  replaced(oid: Oid): Oid {
    const map = this.replacements?.();
    if (!map || map.size === 0) return oid;
    let cur = oid;
    for (let i = 0; i < 5; i++) {
      const next = map.get(cur);
      if (next === undefined) return cur;
      cur = next;
    }
    throw fatal(`replace depth too high for object ${oid}`);
  }

  /**
   * Whether the object exists here. `quick` accepts a stale view: it skips the
   * second look at the disk that catches a concurrent repack.
   */
  has(oid: Oid, quick = false): boolean {
    if (this.virtual.has(oid)) return true;
    if (this.inPacks(oid) || this.inLoose(oid)) return true;
    if (quick) return false;
    this.refresh();
    return this.inPacks(oid) !== null;
  }

  tryInfo(oid: Oid, replace = true): FullObjectInfo | null {
    if (replace) oid = this.replaced(oid);
    const v = this.virtual.get(oid);
    if (v) return { type: v.type, size: v.data.length, where: "cached", diskSize: 0, deltaBase: this.algo.nullOid };
    for (let round = 0; ; round++) {
      const at = this.inPacks(oid);
      if (at) {
        try {
          const i = at.pack.typeAndSize(at.offset);
          const self = at;
          return {
            ...i,
            where: "packed",
            pack: at.pack,
            offset: at.offset,
            get diskSize() {
              return self.pack.endOf(self.offset) - self.offset;
            },
            get deltaBase() {
              return self.pack.info(self.offset).deltaBase;
            },
          };
        } catch (e) {
          this.markBad(at.pack, at.offset, e);
          round = -1;
          continue;
        }
      }
      let damaged = false;
      for (const { path } of this.looseCopies(oid)) {
        const raw = this.platform.fs.readFile(path);
        const h = this.looseHead(raw, oid, path);
        if (h) {
          if (!isObjectType(h.type)) throw fatal("invalid object type", "OBJECT_CORRUPT");
          return { type: h.type, size: h.size, where: "loose", diskSize: raw.length, deltaBase: this.algo.nullOid };
        }
        damaged = true;
      }
      if (damaged) return null;
      if (round === 0) {
        this.refresh();
        continue;
      }
      if (round === 1 && this.options.fetchMissing?.([oid])) {
        this.refresh();
        continue;
      }
      return null;
    }
  }

  private looseHead(raw: Uint8Array, oid: Oid, path: BStr, say: (m: string) => void = (m) => this.error(m)): { type: BStr; size: number; at: number } | null {
    let head: Uint8Array;
    try {
      // One byte more shows whether the data ends there and has the right checksum.
      head = this.platform.zlib.inflatePrefix(raw, MAX_HEADER + 1);
    } catch (e) {
      if (!raw.length) say(`object file ${this.shown(path)} is empty`);
      else {
        say(inflateProblem(e));
        say(`unable to unpack ${oid} header`);
      }
      return null;
    }
    const h = parseLooseHeader(head);
    if (!h) say(headerProblem(head, oid));
    return h;
  }

  /** Whether a damaged stream gives more than it should before the damage shows. */
  private overflows(raw: Uint8Array, size: number): boolean {
    try {
      return this.platform.zlib.inflatePrefix(raw, size + 1).length > size;
    } catch {
      return false;
    }
  }

  private markBad(pack: Pack, offset: number, e: unknown): void {
    if (!(e instanceof BadEntry)) throw e;
    pack.bad.add(offset);
    if (this.lastPack === pack) this.lastPack = null;
  }
  /** A pack whose copy of the object turned out to be damaged. */
  private damagedIn(oid: Oid): Pack | null {
    for (const { pack, offset } of this.packedCopies(oid)) if (pack.bad.has(offset)) return pack;
    return null;
  }

  info(oid: Oid): FullObjectInfo {
    const i = this.tryInfo(oid);
    if (!i) throw new GitError("OBJECT_NOT_FOUND", `unable to get object info for ${oid}`);
    return i;
  }

  typeOf(oid: Oid): ObjectType | null {
    return this.tryInfo(oid)?.type ?? null;
  }

  /** The object, or null when it is nowhere to be found. Corrupt objects throw, `quiet` without details. */
  tryRead(oid: Oid, replace = true, quiet = false): RawObject | null {
    const asked = oid;
    if (replace) oid = this.replaced(oid);
    const v = this.virtual.get(oid);
    if (v) return v;
    for (let round = 0; ; round++) {
      const at = this.inPacks(oid);
      if (at) {
        try {
          return at.pack.read(at.offset);
        } catch (e) {
          this.markBad(at.pack, at.offset, e);
          round = -1;
          continue;
        }
      }
      const loose = this.readAnyLoose(oid, quiet);
      if (loose) return loose;
      if (round === 0) {
        this.refresh();
        continue;
      }
      if (round === 1 && this.options.fetchMissing?.([oid])) {
        this.refresh();
        continue;
      }
      const damaged = this.damagedIn(oid);
      if (damaged) throw fatal(`packed object ${oid} (stored in ${this.shown(damaged.packPath)}) is corrupt`, "OBJECT_CORRUPT");
      if (oid !== asked) throw fatal(`replacement ${oid} not found for ${asked}`, "OBJECT_NOT_FOUND");
      return null;
    }
  }

  /** The object itself (never a replacement), from a certain copy unless that is damaged. */
  readAt(oid: Oid, pack: Pack | null, offset: number): RawObject {
    if (pack && !pack.bad.has(offset)) {
      try {
        return pack.read(offset);
      } catch (e) {
        this.markBad(pack, offset, e);
      }
    }
    const o = this.tryRead(oid, false);
    if (!o) throw fatal(`unable to read ${oid}`, "OBJECT_NOT_FOUND");
    return o;
  }

  /** The first loose copy that is in order. */
  private readAnyLoose(oid: Oid, quiet: boolean): RawObject | null {
    let problem: GitError | null = null;
    for (const { path } of this.looseCopies(oid)) {
      try {
        return this.readLoose(path, oid, quiet);
      } catch (e) {
        if (!(e instanceof GitError)) throw e;
        problem ??= e;
      }
    }
    if (problem) throw problem;
    return null;
  }

  readLoose(path: BStr, oid: Oid, quiet = false): RawObject {
    const say = (m: string): void => void (quiet || this.error(m));
    const raw = this.platform.fs.readFile(path);
    const corrupt = (): GitError => fatal(`loose object ${oid} (stored in ${this.shown(path)}) is corrupt`, "OBJECT_CORRUPT");
    if (raw.length === 0) {
      say(`object file ${this.shown(path)} is empty`);
      throw corrupt();
    }
    let data: Uint8Array;
    let consumed: number;
    try {
      ({ data, consumed } = this.platform.zlib.inflate(raw));
    } catch (e) {
      const h = this.looseHead(raw, oid, path, say);
      if (h) {
        if (!endsEarly(e) && !this.overflows(raw, h.at + h.size)) say(inflateProblem(e));
        say(`corrupt loose object '${oid}'`);
      }
      const problem = corrupt();
      if (!endsEarly(e)) problem.cause = inflateProblem(e);
      throw problem;
    }
    const h = parseLooseHeader(data);
    if (!h) {
      say(headerProblem(data, oid));
      throw corrupt();
    }
    if (consumed < raw.length) {
      say(`garbage at end of loose object '${oid}'`);
      throw corrupt();
    }
    if (data.length - h.at !== h.size) {
      say(`corrupt loose object '${oid}'`);
      throw corrupt();
    }
    if (!isObjectType(h.type)) throw fatal("invalid object type", "OBJECT_CORRUPT");
    return { type: h.type, data: data.subarray(h.at) };
  }

  read(oid: Oid, want?: ObjectType): RawObject {
    const o = this.tryRead(oid);
    if (!o) throw new GitError("OBJECT_NOT_FOUND", want === "tree" ? `unable to read tree (${oid})` : `unable to read ${want && want !== "blob" ? `${want} ` : ""}${oid}`);
    if (want && o.type !== want) throw new GitError("OBJECT_TYPE_MISMATCH", `object ${oid} is a ${o.type}, not a ${want}`);
    return o;
  }

  // ---- writing

  hash(type: string, data: Uint8Array): Oid {
    return this.platform.hash(this.algo.name, unbin(`${type} ${data.length}\0`), data);
  }

  write(type: string, data: Uint8Array): Oid {
    const head = unbin(`${type} ${data.length}\0`);
    const oid = this.platform.hash(this.algo.name, head, data);
    if (this.freshen(oid)) return oid;
    this.writeLoose(oid, concat([head, data]));
    return oid;
  }

  /** Touch an existing copy so that a concurrent prune keeps it. */
  freshen(oid: Oid): boolean {
    const now = this.platform.now() / 1000;
    const at = this.inPacks(oid);
    if (at) {
      if (at.pack.has("mtimes")) return false;
      try {
        this.platform.fs.utimes(at.pack.packPath, now, now);
      } catch {
        return !at.pack.local ? true : false;
      }
      return true;
    }
    const path = this.inLoose(oid);
    if (!path) return false;
    try {
      this.platform.fs.utimes(path, now, now);
      return true;
    } catch {
      return isDirReadable(this.platform, path);
    }
  }

  hasOwnLoose(oid: Oid): boolean {
    return this.platform.fs.lstat(this.loosePath(oid)) !== null;
  }
  /** Store a packed object as a file of its own, dated `time`. */
  loosen(oid: Oid, time: number): void {
    if (this.hasOwnLoose(oid)) return;
    const o = this.tryRead(oid, false);
    if (!o) throw fatal(`cannot read object for ${oid}`, "OBJECT_NOT_FOUND");
    this.writeLoose(oid, concat([unbin(`${o.type} ${o.data.length}\0`), o.data]));
    this.platform.fs.utimes(this.loosePath(oid), time, time);
  }

  private tmpCounter = 0;
  tmpName(prefix: string): BStr {
    return `${prefix}${toHex(this.platform.randomBytes(4))}${(this.tmpCounter++).toString(36)}`;
  }

  /** Files of new objects that wait for the end of their group. */
  readonly aside = new Map<Oid, BStr>();
  private groups = 0;
  private unsafe = false;

  /** Objects written from here on are kept only when `finish` is called, all of them together. Groups may hold others. */
  group(): { finish(): void } & Disposable {
    // Ctrl-C can end the code without disposing of inner groups, so nobody counts down.
    const outer = this.groups++;
    return {
      finish: () => {
        if (outer === 0) this.keepAside();
      },
      [Symbol.dispose]: () => {
        this.groups = outer;
        if (outer === 0) this.dropAside();
      },
    };
  }
  /** Store all that `f` writes, or none of it. */
  transaction<T>(f: () => T): T {
    using all = this.group();
    const r = f();
    all.finish();
    return r;
  }
  /** Put the waiting files at their places. */
  private keepAside(): void {
    const { fs } = this.platform;
    if (this.unsafe) this.options.hardenAll?.();
    this.unsafe = false;
    for (const [oid, tmp] of this.aside) {
      const dir = `${this.dir}/${oid.slice(0, 2)}`;
      const path = `${dir}/${oid.slice(2)}`;
      try {
        try {
          fs.rename(tmp, path);
        } catch (e) {
          if (!isErrno(e, "ENOENT")) throw e;
          mkdirs(fs, dir, (d) => this.options.adjust?.(d, true));
          fs.rename(tmp, path);
        }
      } catch (e) {
        throw this.writeFailure(e);
      }
      this.aside.delete(oid);
    }
  }
  private dropAside(): void {
    for (const [oid, tmp] of this.aside) {
      removeFile(this.platform.fs, tmp);
      this.all()[0]!.noteLoose(oid, false);
    }
    this.aside.clear();
  }

  writeLoose(oid: Oid, full: Uint8Array): void {
    const { fs, zlib } = this.platform;
    const packed = zlib.deflate(full, this.options.looseLevel ?? 1);
    const dir = `${this.dir}/${oid.slice(0, 2)}`;
    const path = `${dir}/${oid.slice(2)}`;
    const waits = this.groups > 0;
    const tmp = `${waits ? this.dir : dir}/${this.tmpName("tmp_obj_")}`;
    let fd: number;
    // Ctrl-C can come at any moment, and what is on the list gets removed.
    if (waits) this.aside.set(oid, tmp);
    try {
      fd = fs.open(tmp, "wx", 0o444);
    } catch (e) {
      this.aside.delete(oid);
      if (!isErrno(e, "ENOENT")) throw this.writeFailure(e);
      try {
        mkdirs(fs, waits ? this.dir : dir, (d) => this.options.adjust?.(d, true));
        fd = fs.open(tmp, "wx", 0o444);
      } catch (e2) {
        throw this.writeFailure(e2);
      }
      if (waits) this.aside.set(oid, tmp);
    }
    try {
      fs.write(fd, packed);
      this.options.harden?.(fd, waits);
      this.unsafe = waits;
    } finally {
      fs.close(fd);
    }
    this.options.adjust?.(tmp, false);
    if (!waits) fs.rename(tmp, path);
    this.all()[0]!.noteLoose(oid);
  }

  private writeFailure(e: unknown): GitError {
    if (isErrno(e, "EACCES", "EPERM", "EROFS")) {
      const dir = this.shown(this.dir);
      if (this.groups > 0) return new GitError("FATAL", "failed to start object transaction", { cause: e, detail: `unable to create temporary object directory in ${dir}: ${strerror(e)}` });
      return new GitError("FATAL", `insufficient permission for adding an object to repository database ${dir}`, { cause: e });
    }
    return new GitError("FATAL", `unable to create temporary file: ${(e as Error).message}`, { cause: e });
  }

  /** Make an object readable in this process without storing it. */
  addVirtual(type: ObjectType, data: Uint8Array): Oid {
    const oid = this.hash(type, data);
    if (!this.virtual.has(oid)) this.virtual.set(oid, { type, data });
    return oid;
  }

  // ---- enumeration

  /** Full names that begin with the hex digits given, sorted. */
  expand(hex: string): Oid[] {
    hex = hex.toLowerCase();
    const out = new Set<Oid>();
    for (const s of this.all()) {
      for (const p of s.scan()) {
        try {
          p.index.prefix(hex, out);
        } catch (e) {
          if (!(e instanceof GitError)) throw e;
        }
      }
      if (hex.length >= 2) {
        const rest = hex.slice(2);
        for (const n of s.loose(hex.slice(0, 2))) if (n.startsWith(rest)) out.add(hex.slice(0, 2) + n);
      }
    }
    for (const o of this.virtual.keys()) if (o.startsWith(hex) && o.length === hex.length) out.add(o);
    return [...out].sort();
  }

  /** Loose objects, in name order, of our own directory (or all with `alternates`). */
  *looseObjects(alternates = false): Generator<{ oid: Oid; path: BStr }> {
    for (const s of alternates ? this.all() : [this.all()[0]!]) {
      for (let i = 0; i < 256; i++) {
        const two = (i < 16 ? "0" : "") + i.toString(16);
        for (const n of [...s.loose(two, true)].sort()) yield { oid: two + n, path: `${s.dir}/${two}/${n}` };
      }
    }
  }

  /** Every object name once: loose objects first, then packs in their own order, which is fast to read. */
  *allByLocation(): Generator<Oid> {
    const seen = new Set<Oid>();
    for (const { oid } of this.looseObjects(true)) {
      if (seen.has(oid)) continue;
      seen.add(oid);
      yield oid;
    }
    for (const p of this.packs()) {
      for (const i of p.order().positions) {
        const oid = p.index.oidAt(i);
        if (seen.has(oid)) continue;
        seen.add(oid);
        yield oid;
      }
    }
  }

  /** Every object name once, in no particular order. */
  *allObjects(): Generator<Oid> {
    const seen = new Set<Oid>();
    for (const { oid } of this.looseObjects(true)) {
      if (seen.has(oid)) continue;
      seen.add(oid);
      yield oid;
    }
    for (const p of this.packs()) {
      const idx = p.index;
      for (let i = 0; i < idx.count; i++) {
        const oid = idx.oidAt(i);
        if (seen.has(oid)) continue;
        seen.add(oid);
        yield oid;
      }
    }
  }

  packDir(): BStr {
    return join(this.dir, "pack");
  }
}

function isDirReadable(p: Platform, path: BStr): boolean {
  return p.fs.access(path, 4);
}
