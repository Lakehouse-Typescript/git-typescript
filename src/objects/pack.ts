import type { FileSystem, Zlib } from "../platform/types.js";
import { fromHex, toHex, u32, u64, type BStr } from "../util/bytes.js";
import { GitError, isErrno } from "../util/errors.js";
import { applyDelta, DeltaError, deltaSizes } from "./delta.js";
import type { HashAlgo, ObjectType, Oid } from "./hash.js";
import { WindowedFile } from "./window.js";

export const OBJ_COMMIT = 1;
export const OBJ_TREE = 2;
export const OBJ_BLOB = 3;
export const OBJ_TAG = 4;
export const OBJ_OFS_DELTA = 6;
export const OBJ_REF_DELTA = 7;

const TYPE_NAMES: (ObjectType | undefined)[] = [undefined, "commit", "tree", "blob", "tag"];
export const TYPE_CODES: Record<ObjectType, number> = { commit: 1, tree: 2, blob: 3, tag: 4 };
export function packTypeName(code: number): ObjectType {
  const t = TYPE_NAMES[code];
  if (!t) throw new GitError("OBJECT_CORRUPT", `unknown object type ${code}`);
  return t;
}

/** Bytes of a table of names that are looked at in one go. */
const NEARBY = 4096;

/** Sorted object names with their pack offsets, from a .idx file (v1 or v2). */
export class PackIndex {
  readonly count: number;
  readonly version: 1 | 2;
  private readonly file: WindowedFile;
  private readonly fanout: Uint8Array;
  private readonly raw: number;
  /** The name that is being looked up. */
  private readonly wanted: Uint8Array;
  private readonly oidBase: number;
  private readonly stride: number;
  private readonly offBase: number;
  private readonly crcBase: number;
  private readonly bigBase: number;

  constructor(
    fs: FileSystem,
    readonly path: BStr,
    readonly algo: HashAlgo,
    shown: BStr = path,
  ) {
    this.raw = algo.rawsz;
    this.wanted = new Uint8Array(this.raw);
    this.file = new WindowedFile(fs, path);
    const head = this.file.slice(0, 8 + 1024);
    if (this.file.size < 4 * 256 + 2 * this.raw) {
      this.close();
      throw new GitError("OBJECT_CORRUPT", `index file ${shown} is too small`);
    }
    if (u32(head, 0) === 0xff744f63) {
      const v = u32(head, 4);
      if (v !== 2) {
        this.close();
        throw new GitError("OBJECT_CORRUPT", `index file ${shown} is version ${v} and is not supported by this binary (try upgrading GIT to a newer version)`);
      }
      this.version = 2;
      this.fanout = head.subarray(8, 8 + 1024);
      this.count = u32(this.fanout, 1020);
      this.oidBase = 8 + 1024;
      this.stride = this.raw;
      this.crcBase = this.oidBase + this.count * this.raw;
      this.offBase = this.crcBase + this.count * 4;
      this.bigBase = this.offBase + this.count * 4;
    } else {
      this.version = 1;
      this.fanout = head.subarray(0, 1024);
      this.count = u32(this.fanout, 1020);
      this.oidBase = 1024 + 4;
      this.stride = this.raw + 4;
      this.offBase = 1024;
      this.crcBase = -1;
      this.bigBase = -1;
    }
    let prev = 0;
    for (let i = 0; i < 256; i++) {
      const n = u32(this.fanout, i * 4);
      if (n < prev) {
        this.close();
        throw new GitError("OBJECT_CORRUPT", `non-monotonic index ${shown}`);
      }
      prev = n;
    }
    const min = this.version === 2 ? this.bigBase + 2 * this.raw : 1024 + this.count * this.stride + 2 * this.raw;
    const max = this.version === 2 ? min + Math.max(0, this.count - 1) * 8 : min;
    if (this.file.size < min || this.file.size > max) {
      this.close();
      throw new GitError("OBJECT_CORRUPT", `wrong index v${this.version} file size in ${shown}`);
    }
  }

  close(): void {
    this.file.close();
  }

  range(firstByte: number): [number, number] {
    return [firstByte === 0 ? 0 : u32(this.fanout, (firstByte - 1) * 4), u32(this.fanout, firstByte * 4)];
  }

  oidAt(i: number): Oid {
    return toHex(this.file.slice(this.oidBase + i * this.stride, this.raw));
  }

  rawOidAt(i: number): Uint8Array {
    return this.file.slice(this.oidBase + i * this.stride, this.raw);
  }

  offsetAt(i: number): number {
    if (this.version === 1) return u32(this.file.slice(this.offBase + i * this.stride, 4), 0);
    const v = u32(this.file.slice(this.offBase + i * 4, 4), 0);
    if (v < 0x80000000) return v;
    const at = this.bigBase + (v - 0x80000000) * 8;
    if (at + 8 > this.file.size) throw new GitError("OBJECT_CORRUPT", `offset beyond end of pack index ${this.path} (truncated index?)`);
    return u64(this.file.slice(at, 8), 0);
  }

  /** Offsets kept in the 64-bit table. */
  *wideOffsets(): Generator<number> {
    if (this.version === 1) return;
    for (let i = 0; i < this.count; i++) {
      if (u32(this.file.slice(this.offBase + i * 4, 4), 0) >= 0x80000000) yield this.offsetAt(i);
    }
  }

  crcAt(i: number): number | null {
    return this.version === 1 ? null : u32(this.file.slice(this.crcBase + i * 4, 4), 0);
  }

  /** Position of the first name >= `prefix` padded with zeros. */
  private lower(want: Uint8Array): number {
    let [lo, hi] = this.range(want[0]!);
    const { file, oidBase, stride } = this;
    // One piece of the table is cheaper than many names of it.
    let b: Uint8Array | null = null;
    let first = 0;
    while (lo < hi) {
      if (!b && (hi - lo) * stride <= NEARBY) {
        first = lo;
        b = file.slice(oidBase + lo * stride, (hi - lo) * stride);
      }
      const mid = (lo + hi) >>> 1;
      const name = b ?? file.slice(oidBase + mid * stride, this.raw);
      let at = b ? (mid - first) * stride : 0;
      let c = 0;
      for (let k = 0; k < want.length && c === 0; k++) c = name[at++]! - want[k]!;
      if (c < 0) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  /** Position of an object in name order, or -1. */
  find(oid: Oid): number {
    if (oid.length !== 2 * this.raw) return -1;
    const want = fromHex(oid, this.wanted);
    const i = this.lower(want);
    if (i >= this.count) return -1;
    const b = this.file.slice(this.oidBase + i * this.stride, this.raw);
    for (let k = 0; k < want.length; k++) if (b[k] !== want[k]) return -1;
    return i;
  }

  offset(oid: Oid): number {
    const i = this.find(oid);
    return i < 0 ? -1 : this.offsetAt(i);
  }

  /** Every name that starts with the given hex digits. */
  prefix(hex: string, out: Set<Oid>): void {
    const full = hex.length & 1 ? hex + "0" : hex;
    for (let i = this.lower(fromHex(full)); i < this.count; i++) {
      const o = this.oidAt(i);
      if (!o.startsWith(hex)) break;
      out.add(o);
    }
  }

  packChecksum(): string {
    return toHex(this.file.slice(this.file.size - 2 * this.raw, this.raw));
  }
}

export interface PackEntry {
  /** Raw type code, possibly a delta. */
  code: number;
  /** Size of the inflated entry (of the delta itself for deltas). */
  size: number;
  /** Where the zlib data starts. */
  dataAt: number;
  baseOffset?: number;
  baseOid?: Oid;
}

const isDelta = (e: PackEntry): boolean => e.code === OBJ_OFS_DELTA || e.code === OBJ_REF_DELTA;

export interface PackedInfo {
  type: ObjectType;
  size: number;
  /** Bytes the entry takes in the pack. */
  diskSize: number;
  deltaBase: Oid;
}

/** Recently used delta bases, bounded by bytes. When the newer half is full, the older one is dropped. */
export class BaseCache {
  private newer = new Map<string, { type: ObjectType; data: Uint8Array }>();
  private older = this.newer;
  private bytes = 0;
  constructor(private readonly limit = 96 << 20) {}
  get(k: string): { type: ObjectType; data: Uint8Array } | undefined {
    const v = this.newer.get(k);
    if (v) return v;
    const o = this.older.get(k);
    if (o) this.put(k, o);
    return o;
  }
  put(k: string, v: { type: ObjectType; data: Uint8Array }): void {
    if (this.newer.has(k) || v.data.length > this.limit / 4) return;
    this.newer.set(k, v);
    this.bytes += v.data.length + 200;
    if (this.bytes <= this.limit / 2) return;
    this.older = this.newer;
    this.newer = new Map();
    this.bytes = 0;
  }
}

/** What packs need from the object store they belong to. */
export interface PackHome {
  readonly fs: FileSystem;
  readonly zlib: Zlib;
  readonly algo: HashAlgo;
  readonly cache: BaseCache;
  /** Compare entries with the CRC in the index before using them. */
  readonly checkEntries: boolean;
  /** Path as it appears in messages. */
  shown(path: BStr): BStr;
  error(message: string): void;
  /** Another copy of an object whose copy here is damaged. */
  spare(oid: Oid): { type: ObjectType; data: Uint8Array } | null;
  spareType(oid: Oid): ObjectType | null;
}

/** An entry that cannot be read; what is wrong with it has been reported. */
export class BadEntry extends GitError {
  constructor() {
    super("OBJECT_CORRUPT", "the pack is damaged");
  }
}

let packSerial = 0;

export class Pack {
  private indexFile: PackIndex | null = null;
  private data: WindowedFile | null = null;
  private broken = false;
  private reverse: { offsets: Float64Array; positions: Uint32Array } | null = null;
  private readonly serial = `${packSerial++}:`;
  /** Offsets that failed to unpack, so another copy is used instead. */
  readonly bad = new Set<number>();
  readonly packPath: BStr;
  /** "pack-<hash>" */
  readonly name: BStr;
  private readonly marks = new Map<string, boolean>();
  /** Listed by an index over many packs. */
  covered = false;

  readonly algo: HashAlgo;

  constructor(
    private readonly home: PackHome,
    readonly idxPath: BStr,
    readonly mtime: number,
    readonly local: boolean,
  ) {
    this.algo = home.algo;
    this.packPath = idxPath.slice(0, -4) + ".pack";
    this.name = this.packPath.slice(this.packPath.lastIndexOf("/") + 1, -5);
  }

  get indexName(): BStr {
    return this.name + ".idx";
  }

  /** Whether a sidecar such as "keep", "promisor" or "mtimes" exists. */
  has(ext: string): boolean {
    let v = this.marks.get(ext);
    if (v === undefined) {
      v = this.home.fs.stat(this.sidecar(ext)) !== null;
      this.marks.set(ext, v);
    }
    return v;
  }
  sidecar(ext: string): BStr {
    return this.idxPath.slice(0, -4) + "." + ext;
  }

  get index(): PackIndex {
    return (this.indexFile ??= new PackIndex(this.home.fs, this.idxPath, this.algo, this.home.shown(this.idxPath)));
  }

  get file(): WindowedFile {
    return (this.data ??= this.open());
  }
  /** The file, if it is the pack that the index is about. */
  private open(): WindowedFile {
    const f = new WindowedFile(this.home.fs, this.packPath);
    const shown = this.home.shown(this.packPath);
    const wrong = (what: string): GitError => {
      f.close();
      return new GitError("OBJECT_CORRUPT", what);
    };
    if (f.size < 12) throw wrong(`file ${shown} is far too short to be a packfile`);
    const h = f.slice(0, 12);
    const [magic, version, count] = [u32(h, 0), u32(h, 4), u32(h, 8)];
    if (magic !== 0x5041434b) throw wrong(`file ${shown} is not a GIT packfile`);
    if (version !== 2 && version !== 3) throw wrong(`packfile ${shown} is version ${version} and not supported (try upgrading GIT to a newer version)`);
    if (count !== this.count) throw wrong(`packfile ${shown} claims to have ${count} objects while index indicates ${this.count} objects`);
    const { rawsz } = this.algo;
    if (f.size < 12 + rawsz || toHex(f.slice(f.size - rawsz, rawsz)) !== this.index.packChecksum()) throw wrong(`packfile ${shown} does not match index`);
    return f;
  }

  /** Whether the file is there and fits the index; says once what is wrong. */
  usable(): boolean {
    if (this.data) return true;
    if (this.broken) return false;
    try {
      this.data = this.open();
      return true;
    } catch (e) {
      if (!(e instanceof GitError) && !isErrno(e, "ENOENT", "EACCES", "EPERM", "ENOTDIR")) throw e;
      this.broken = true;
      this.home.error(e instanceof GitError ? e.message : `packfile ${this.home.shown(this.packPath)} cannot be accessed`);
      return false;
    }
  }

  get count(): number {
    return this.index.count;
  }
  get size(): number {
    return this.file.size;
  }

  close(): void {
    this.indexFile?.close();
    this.data?.close();
    this.indexFile = null;
    this.data = null;
  }

  entry(off: number): PackEntry {
    const b = this.file.slice(off, 32 + this.algo.rawsz);
    let p = 0;
    let c = b[p++]!;
    const code = (c >> 4) & 7;
    let size = c & 15;
    let mul = 16;
    while (c & 0x80) {
      c = b[p++]!;
      size += (c & 0x7f) * mul;
      mul *= 128;
    }
    if (code === OBJ_OFS_DELTA) {
      c = b[p++]!;
      let d = c & 0x7f;
      while (c & 0x80) {
        c = b[p++]!;
        d = (d + 1) * 128 + (c & 0x7f);
      }
      return { code, size, dataAt: off + p, baseOffset: d > 0 && d < off ? off - d : -1 };
    }
    if (code === OBJ_REF_DELTA) {
      if (p + this.algo.rawsz > b.length) return { code, size, dataAt: off + p, baseOffset: -1 };
      const baseOid = toHex(b, p, p + this.algo.rawsz);
      return { code, size, dataAt: off + p + this.algo.rawsz, baseOid };
    }
    return { code, size, dataAt: off + p };
  }

  /** Inflated bytes of the entry itself, which for deltas is the delta. */
  inflate(e: PackEntry): Uint8Array {
    const room = this.file.size - this.algo.rawsz - e.dataAt;
    const guess = Math.min(room, e.size + (e.size >>> 6) + 64);
    try {
      return this.home.zlib.inflate(this.file.slice(e.dataAt, guess), e.size).data;
    } catch (err) {
      if ((err as { code?: string }).code !== "Z_BUF_ERROR" || guess === room) throw err;
      return this.home.zlib.inflate(this.file.slice(e.dataAt, room), e.size).data;
    }
  }

  /** Where the base of a delta is in this pack, or -1. */
  private baseOf(e: PackEntry): number {
    if (e.baseOffset === undefined) return this.index.offset(e.baseOid!);
    return e.baseOffset;
  }
  oidAt(off: number): Oid | null {
    const i = this.orderOf(off);
    return i < 0 ? null : this.index.oidAt(this.order().positions[i]!);
  }

  private unpack(e: PackEntry): Uint8Array | null {
    try {
      const data = this.inflate(e);
      if (data.length === e.size) return data;
    } catch (err) {
      const { code, message } = err as { code?: string; message: string };
      if (code === undefined || !code.startsWith("Z_")) throw err;
      if (code !== "Z_BUF_ERROR") this.home.error(`inflate: data stream error (${message})`);
    }
    return null;
  }

  /** The object at `off`. When it is damaged this says how and throws BadEntry. */
  read(off: number): { type: ObjectType; data: Uint8Array } {
    const { home } = this;
    const path = (): BStr => home.shown(this.packPath);
    const chain: { at: number; e: PackEntry }[] = [];
    let at = off;
    let base: { type: ObjectType; data: Uint8Array } | null | undefined;
    for (;;) {
      base = home.cache.get(this.serial + at);
      if (base) break;
      const e = this.entry(at);
      if (isDelta(e)) {
        chain.push({ at, e });
        const next = this.baseOf(e);
        if (next < 0) {
          const from = e.baseOid ? e.dataAt - this.algo.rawsz : this.refAt(at);
          home.error(`failed to validate delta base reference at offset ${from} from ${path()}`);
          chain.pop();
          base = null;
          break;
        }
        if (chain.length > this.count) throw new GitError("OBJECT_CORRUPT", "delta chain does not end");
        at = next;
        continue;
      }
      const type = TYPE_NAMES[e.code];
      if (!type) home.error(`unknown object type ${e.code} at offset ${at} in ${path()}`);
      const data = type && this.sound(at) ? this.unpack(e) : null;
      base = data && { type: type!, data };
      if (base && chain.length > 0) home.cache.put(this.serial + at, base);
      break;
    }
    for (let i = chain.length - 1; i >= 0; i--) {
      const { at: here, e } = chain[i]!;
      if (!base) {
        const oid = this.oidAt(at);
        if (oid) {
          if (!this.bad.has(at)) home.error(`failed to read delta base object ${oid} at offset ${at} from ${path()}`);
          this.bad.add(at);
          base = home.spare(oid);
        }
      }
      at = here;
      if (!base) continue;
      const ok = this.sound(at);
      const delta = ok ? this.unpack(e) : null;
      if (!ok) base = null;
      else if (!delta) {
        home.error(`failed to unpack compressed delta at offset ${e.dataAt} from ${path()}`);
        base = null;
      }
      if (!base || !delta) continue;
      try {
        base = { type: base.type, data: applyDelta(base.data, delta) };
      } catch (err) {
        if (!(err instanceof DeltaError)) throw err;
        if (err.message) home.error(err.message);
        home.error("failed to apply delta");
        base = null;
        continue;
      }
      if (i > 0) home.cache.put(this.serial + here, base);
    }
    if (!base) throw new BadEntry();
    return base;
  }

  private sound(off: number): boolean {
    if (!this.home.checkEntries || this.checked.has(off)) return true;
    if (!this.crcMatches(off)) return false;
    this.checked.add(off);
    return true;
  }
  private readonly checked = new Set<number>();
  /** Whether the bytes of an entry are as the index says; if not, that is reported and the entry shunned. */
  crcMatches(off: number, bytes?: Uint8Array): boolean {
    const { index, home } = this;
    const row = this.order().positions[this.orderOf(off)];
    const crc = row === undefined ? null : index.crcAt(row);
    if (crc === null || home.zlib.crc32(bytes ?? this.file.slice(off, this.endOf(off) - off)) === crc) return true;
    if (!this.bad.has(off)) home.error(`bad packed object CRC for ${index.oidAt(row!)}`);
    this.bad.add(off);
    return false;
  }

  /** Where the base reference of an entry starts. */
  private refAt(off: number): number {
    const b = this.file.slice(off, 32);
    let p = 0;
    while (b[p++]! & 0x80);
    return off + p;
  }

  /** Type and size without rebuilding the object. */
  typeAndSize(off: number): { type: ObjectType; size: number } {
    const e = this.entry(off);
    if (!isDelta(e)) return { type: this.typeOf(off, e), size: e.size };
    // A long Huffman table can fill the first window without giving any output.
    let window = 256;
    let size: number;
    try {
      const { zlib } = this.home;
      let head = zlib.inflatePrefix(this.file.slice(e.dataAt, window), 20);
      while (head.length < 20 && head.length < e.size && window < 1 << 16) head = zlib.inflatePrefix(this.file.slice(e.dataAt, (window *= 4)), 20);
      size = deltaSizes(head).target;
    } catch (err) {
      const { code, message } = err as { code?: string; message: string };
      if (code?.startsWith("Z_")) this.home.error(`inflate: data stream error (${message})`);
      else if (!(err instanceof DeltaError)) throw err;
      this.home.error("delta data unpack-initial failed");
      throw new BadEntry();
    }
    return { type: this.typeOf(off, e), size };
  }

  typeOf(off: number, e = this.entry(off)): ObjectType {
    let at = off;
    const chain: number[] = [];
    while (isDelta(e) && chain.length <= this.count) {
      const next = this.baseOf(e);
      if (next < 0) break;
      chain.push(at);
      e = this.entry((at = next));
    }
    const type = TYPE_NAMES[e.code];
    if (type) return type;
    if (at === off && !isDelta(e)) this.home.error(`unknown object type ${e.code} at offset ${off} in ${this.home.shown(this.packPath)}`);
    for (; at !== off; at = chain.pop()!) {
      const oid = this.oidAt(at);
      if (!oid) continue;
      this.bad.add(at);
      const other = this.home.spareType(oid);
      if (other) return other;
    }
    throw new BadEntry();
  }

  /** Offsets in pack order with the matching positions in name order. */
  order(): { offsets: Float64Array; positions: Uint32Array } {
    if (!this.reverse) {
      const n = this.index.count;
      const byName = new Float64Array(n);
      for (let i = 0; i < n; i++) byName[i] = this.index.offsetAt(i);
      const positions = Uint32Array.from({ length: n }, (_, i) => i).sort((a, b) => byName[a]! - byName[b]!);
      const offsets = new Float64Array(n);
      for (let i = 0; i < n; i++) offsets[i] = byName[positions[i]!]!;
      this.reverse = { offsets, positions };
    }
    return this.reverse;
  }

  /** Index of `off` in pack order. */
  orderOf(off: number): number {
    const { offsets } = this.order();
    let lo = 0;
    let hi = offsets.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (offsets[mid]! < off) lo = mid + 1;
      else hi = mid;
    }
    return offsets[lo] === off ? lo : -1;
  }

  /** Where the entry at `off` stops. */
  endOf(off: number): number {
    const { offsets } = this.order();
    const i = this.orderOf(off);
    return i + 1 < offsets.length ? offsets[i + 1]! : this.file.size - this.algo.rawsz;
  }

  info(off: number): PackedInfo {
    const e = this.entry(off);
    let deltaBase = this.algo.nullOid;
    if (e.baseOid) deltaBase = e.baseOid;
    else if (e.baseOffset !== undefined) deltaBase = this.oidAt(e.baseOffset) ?? deltaBase;
    return { ...this.typeAndSize(off), diskSize: this.endOf(off) - off, deltaBase };
  }

  checksum(): string {
    return toHex(this.file.slice(this.file.size - this.algo.rawsz, this.algo.rawsz));
  }
}
