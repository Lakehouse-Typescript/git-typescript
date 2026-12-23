import type { FileSystem, Zlib } from "../platform/types.js";
import { fromHex, toHex, u32, u64, type BStr } from "../util/bytes.js";
import { GitError } from "../util/errors.js";
import { applyDelta, deltaSizes } from "./delta.js";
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

/** Sorted object names with their pack offsets, from a .idx file (v1 or v2). */
export class PackIndex {
  readonly count: number;
  readonly version: 1 | 2;
  private readonly file: WindowedFile;
  private readonly fanout: Uint8Array;
  private readonly raw: number;
  private readonly oidBase: number;
  private readonly stride: number;
  private readonly offBase: number;
  private readonly crcBase: number;
  private readonly bigBase: number;

  constructor(
    fs: FileSystem,
    readonly path: BStr,
    readonly algo: HashAlgo,
  ) {
    this.raw = algo.rawsz;
    this.file = new WindowedFile(fs, path);
    const head = this.file.slice(0, 8 + 1024);
    if (this.file.size < 4 * 256 + 2 * this.raw) {
      this.close();
      throw new GitError("OBJECT_CORRUPT", `index file ${path} is too small`);
    }
    if (u32(head, 0) === 0xff744f63) {
      const v = u32(head, 4);
      if (v !== 2) {
        this.close();
        throw new GitError("OBJECT_CORRUPT", `index file ${path} is version ${v} and is not supported by this binary (try upgrading GIT to a newer version)`);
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
        throw new GitError("OBJECT_CORRUPT", `non-monotonic index ${path}`);
      }
      prev = n;
    }
    const min = this.version === 2 ? this.bigBase + 2 * this.raw : 1024 + this.count * this.stride + 2 * this.raw;
    if (this.file.size < min) {
      this.close();
      throw new GitError("OBJECT_CORRUPT", `wrong index v${this.version} file size in ${path}`);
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
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const b = this.file.slice(this.oidBase + mid * this.stride, this.raw);
      let c = 0;
      for (let k = 0; k < want.length; k++) {
        c = b[k]! - want[k]!;
        if (c !== 0) break;
      }
      if (c < 0) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  /** Position of an object in name order, or -1. */
  find(oid: Oid): number {
    const want = fromHex(oid);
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

export interface PackedInfo {
  type: ObjectType;
  size: number;
  /** Bytes the entry takes in the pack. */
  diskSize: number;
  deltaBase: Oid;
}

/** Recently used delta bases, bounded by bytes. */
export class BaseCache {
  private readonly map = new Map<string, { type: ObjectType; data: Uint8Array }>();
  private bytes = 0;
  constructor(private readonly limit = 96 << 20) {}
  get(k: string): { type: ObjectType; data: Uint8Array } | undefined {
    const v = this.map.get(k);
    if (v) {
      this.map.delete(k);
      this.map.set(k, v);
    }
    return v;
  }
  put(k: string, v: { type: ObjectType; data: Uint8Array }): void {
    if (this.map.has(k) || v.data.length > this.limit / 4) return;
    this.map.set(k, v);
    this.bytes += v.data.length + 200;
    for (const [old, o] of this.map) {
      if (this.bytes <= this.limit) break;
      this.map.delete(old);
      this.bytes -= o.data.length + 200;
    }
  }
}

let packSerial = 0;

export class Pack {
  private indexFile: PackIndex | null = null;
  private data: WindowedFile | null = null;
  private reverse: { offsets: Float64Array; positions: Uint32Array } | null = null;
  private readonly serial = `${packSerial++}:`;
  /** Offsets that failed to unpack, so another copy is used instead. */
  readonly bad = new Set<number>();
  readonly packPath: BStr;
  /** "pack-<hash>" */
  readonly name: BStr;
  private readonly marks = new Map<string, boolean>();

  constructor(
    private readonly fs: FileSystem,
    private readonly zlib: Zlib,
    readonly algo: HashAlgo,
    readonly idxPath: BStr,
    readonly mtime: number,
    readonly local: boolean,
    private readonly cache: BaseCache,
  ) {
    this.packPath = idxPath.slice(0, -4) + ".pack";
    this.name = this.packPath.slice(this.packPath.lastIndexOf("/") + 1, -5);
  }

  /** Whether a sidecar such as "keep", "promisor" or "mtimes" exists. */
  has(ext: string): boolean {
    let v = this.marks.get(ext);
    if (v === undefined) {
      v = this.fs.stat(this.sidecar(ext)) !== null;
      this.marks.set(ext, v);
    }
    return v;
  }
  sidecar(ext: string): BStr {
    return this.idxPath.slice(0, -4) + "." + ext;
  }

  get index(): PackIndex {
    return (this.indexFile ??= new PackIndex(this.fs, this.idxPath, this.algo));
  }

  get file(): WindowedFile {
    if (!this.data) {
      const f = new WindowedFile(this.fs, this.packPath);
      const h = f.slice(0, 12);
      if (f.size < 12 + this.algo.rawsz || u32(h, 0) !== 0x5041434b) {
        f.close();
        throw new GitError("OBJECT_CORRUPT", `file ${this.packPath} is not a GIT packfile`);
      }
      const v = u32(h, 4);
      if (v !== 2 && v !== 3) {
        f.close();
        throw new GitError("OBJECT_CORRUPT", `packfile ${this.packPath} is version ${v} and not supported (try upgrading GIT to a newer version)`);
      }
      this.data = f;
    }
    return this.data;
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
      if (d <= 0 || d >= off) throw new GitError("OBJECT_CORRUPT", `delta base offset is out of bound`);
      return { code, size, dataAt: off + p, baseOffset: off - d };
    }
    if (code === OBJ_REF_DELTA) {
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
      return this.zlib.inflate(this.file.slice(e.dataAt, guess), e.size).data;
    } catch (err) {
      if ((err as { code?: string }).code !== "Z_BUF_ERROR" || guess === room) throw err;
      return this.zlib.inflate(this.file.slice(e.dataAt, room), e.size).data;
    }
  }

  private baseOffsetOf(e: PackEntry): number {
    if (e.baseOffset !== undefined) return e.baseOffset;
    const o = this.index.offset(e.baseOid!);
    if (o < 0) throw new GitError("OBJECT_CORRUPT", `delta base ${e.baseOid} is not in ${this.packPath}`);
    return o;
  }

  read(off: number): { type: ObjectType; data: Uint8Array } {
    const chain: { at: number; e: PackEntry }[] = [];
    let at = off;
    let base: { type: ObjectType; data: Uint8Array } | undefined;
    for (;;) {
      base = this.cache.get(this.serial + at);
      if (base) break;
      const e = this.entry(at);
      if (e.code !== OBJ_OFS_DELTA && e.code !== OBJ_REF_DELTA) {
        base = { type: packTypeName(e.code), data: this.inflate(e) };
        if (chain.length > 0) this.cache.put(this.serial + at, base);
        break;
      }
      chain.push({ at, e });
      if (chain.length > 100000) throw new GitError("OBJECT_CORRUPT", "delta chain does not end");
      at = this.baseOffsetOf(e);
    }
    for (let i = chain.length - 1; i >= 0; i--) {
      const { at: here, e } = chain[i]!;
      base = { type: base.type, data: applyDelta(base.data, this.inflate(e)) };
      if (i > 0) this.cache.put(this.serial + here, base);
    }
    return base;
  }

  /** Type and size without rebuilding the object. */
  typeAndSize(off: number): { type: ObjectType; size: number } {
    let e = this.entry(off);
    let size = e.size;
    if (e.code === OBJ_OFS_DELTA || e.code === OBJ_REF_DELTA) {
      // A long Huffman table can fill the first window without giving any output.
      let window = 256;
      let head = this.zlib.inflatePrefix(this.file.slice(e.dataAt, window), 20);
      while (head.length < 20 && head.length < e.size && window < 1 << 16) head = this.zlib.inflatePrefix(this.file.slice(e.dataAt, (window *= 4)), 20);
      size = deltaSizes(head).target;
      while (e.code === OBJ_OFS_DELTA || e.code === OBJ_REF_DELTA) e = this.entry(this.baseOffsetOf(e));
    }
    return { type: packTypeName(e.code), size };
  }

  typeOf(off: number): ObjectType {
    let e = this.entry(off);
    while (e.code === OBJ_OFS_DELTA || e.code === OBJ_REF_DELTA) e = this.entry(this.baseOffsetOf(e));
    return packTypeName(e.code);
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
    else if (e.baseOffset !== undefined) {
      const i = this.orderOf(e.baseOffset);
      if (i >= 0) deltaBase = this.index.oidAt(this.order().positions[i]!);
    }
    return { ...this.typeAndSize(off), diskSize: this.endOf(off) - off, deltaBase };
  }

  checksum(): string {
    return toHex(this.file.slice(this.file.size - this.algo.rawsz, this.algo.rawsz));
  }
}
