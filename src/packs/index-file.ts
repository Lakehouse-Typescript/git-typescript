import type { HashAlgo, Oid } from "../objects/hash.js";
import type { Context } from "../context.js";
import type { FileSystem, Platform } from "../platform/types.js";
import type { Repository } from "../repository.js";
import { concat, fromHex, putU32, putU64, toHex, u32, type BStr } from "../util/bytes.js";
import { fatal, isErrno } from "../util/errors.js";
import { mkdirs, removeFile } from "../util/fsutil.js";

/** The files that lie next to a pack: names and offsets (.idx), pack order (.rev), ages of unreachable objects (.mtimes). */

export interface IndexRow {
  oid: Oid;
  offset: number;
  crc: number;
}
export interface IndexStyle {
  version: 1 | 2;
  /** Offsets from here on use the 64-bit table even if they would fit. */
  bigFrom: number;
}
export const DEFAULT_INDEX: IndexStyle = { version: 2, bigFrom: 0x80000000 };

const byOid = (a: IndexRow, b: IndexRow): number => (a.oid < b.oid ? -1 : a.oid > b.oid ? 1 : 0);
export function sortRows(rows: IndexRow[]): IndexRow[] {
  for (let i = 1; i < rows.length; i++) if (rows[i - 1]!.oid > rows[i]!.oid) return rows.sort(byOid);
  return rows;
}

/** Counts of names whose first byte is at most n. `first` gives the first byte of row i. */
export function fanout(n: number, first: (i: number) => number): Uint8Array {
  const counts = new Uint32Array(256);
  for (let i = 0; i < n; i++) counts[first(i)]!++;
  const out = new Uint8Array(1024);
  let sum = 0;
  for (let i = 0; i < 256; i++) putU32(out, i * 4, (sum += counts[i]!));
  return out;
}

/** Contents of a .idx file. `rows` must be in name order. */
export function encodeIndex(platform: Platform, algo: HashAlgo, rows: readonly IndexRow[], packChecksum: Oid, style: IndexStyle = DEFAULT_INDEX): Uint8Array {
  const n = rows.length;
  const raw = algo.rawsz;
  const table = fanout(n, (i) => parseInt(rows[i]!.oid.slice(0, 2), 16));
  const parts: Uint8Array[] = [];
  if (style.version === 1) {
    const body = new Uint8Array(n * (4 + raw));
    rows.forEach((r, i) => {
      if (r.offset > 0xffffffff) throw fatal("pack too large for the version 1 index format");
      putU32(body, i * (4 + raw), r.offset);
      fromHex(r.oid, body, i * (4 + raw) + 4);
    });
    parts.push(table, body);
  } else {
    const names = new Uint8Array(n * raw);
    const crcs = new Uint8Array(n * 4);
    const offsets = new Uint8Array(n * 4);
    const big: number[] = [];
    for (let i = 0; i < n; i++) {
      const r = rows[i]!;
      fromHex(r.oid, names, i * raw);
      putU32(crcs, i * 4, r.crc);
      if (r.offset >= 0x80000000 || r.offset >= style.bigFrom) {
        putU32(offsets, i * 4, 0x80000000 + big.length);
        big.push(r.offset);
      } else putU32(offsets, i * 4, r.offset);
    }
    const large = new Uint8Array(big.length * 8);
    big.forEach((v, i) => putU64(large, i * 8, v));
    parts.push(new Uint8Array([0xff, 0x74, 0x4f, 0x63, 0, 0, 0, 2]), table, names, crcs, offsets, large);
  }
  return sealed(platform, algo, [...parts, fromHex(packChecksum)]);
}

/** Append the checksum that ends most of these files. */
export function sealed(platform: Platform, algo: HashAlgo, parts: readonly Uint8Array[]): Uint8Array {
  return concat([...parts, fromHex(platform.hash(algo.name, ...parts))]);
}

function sideHeader(magic: string, algo: HashAlgo): Uint8Array {
  const h = new Uint8Array(12);
  for (let i = 0; i < 4; i++) h[i] = magic.charCodeAt(i);
  putU32(h, 4, 1);
  putU32(h, 8, algo.version);
  return h;
}

/** Contents of a .rev file: positions in name order, listed by offset. */
export function encodeReverse(platform: Platform, algo: HashAlgo, positions: ArrayLike<number>, packChecksum: Oid): Uint8Array {
  const body = new Uint8Array(positions.length * 4);
  for (let i = 0; i < positions.length; i++) putU32(body, i * 4, positions[i]!);
  return sealed(platform, algo, [sideHeader("RIDX", algo), body, fromHex(packChecksum)]);
}

export function reverseOrder(rows: readonly IndexRow[]): Uint32Array {
  return Uint32Array.from({ length: rows.length }, (_, i) => i).sort((a, b) => rows[a]!.offset - rows[b]!.offset);
}

/** Contents of a .mtimes file: one time per object, in name order. */
export function encodeMtimes(platform: Platform, algo: HashAlgo, times: ArrayLike<number>, packChecksum: Oid): Uint8Array {
  const body = new Uint8Array(times.length * 4);
  for (let i = 0; i < times.length; i++) putU32(body, i * 4, times[i]!);
  return sealed(platform, algo, [sideHeader("MTME", algo), body, fromHex(packChecksum)]);
}

/** Where files go; `repo` is absent when indexing a pack outside of any repository. */
export interface Place {
  readonly ctx: Context;
  readonly repo: Repository | null;
}

/** Write a finished read-only file under a temporary name, then move it into place. */
export function installFile(at: Place, path: BStr, data: Uint8Array, prefix: string): void {
  const { fs } = at.ctx;
  const slash = path.lastIndexOf("/");
  const { fd, path: tmp } = createTemp(at, path.slice(0, slash), prefix, 0o444);
  try {
    fs.write(fd, data);
    if (at.repo?.fsyncs("pack-metadata")) at.repo.ctx.sync(fd);
  } finally {
    fs.close(fd);
  }
  at.repo?.adjustShared(tmp, false);
  fs.rename(tmp, path);
}

/** Open a new file with a name of its own in `dir`, which is created when needed. It is gone at the end unless it got another name. */
export function createTemp(at: Place, dir: BStr, prefix: string, mode: number): { fd: number; path: BStr } {
  const { fs } = at.ctx;
  for (let tries = 0; ; tries++) {
    const path = `${dir}/${prefix}${toHex(at.ctx.platform.randomBytes(4))}`;
    try {
      const fd = fs.open(path, "wx+", mode);
      at.ctx.onExit(() => removeFile(fs, path));
      return { fd, path };
    } catch (e) {
      if (isErrno(e, "ENOENT") && tries === 0) mkdirs(fs, dir, (d) => at.repo?.adjustShared(d, true));
      else if (!isErrno(e, "EEXIST") || tries > 50) throw fatal(`unable to create '${path}': ${(e as Error).message}`);
    }
  }
}

/** The trailing checksum of a file and whether it fits the contents. */
export function trailer(platform: Platform, algo: HashAlgo, b: Uint8Array): { stored: Oid; ok: boolean } {
  const at = b.length - algo.rawsz;
  const stored = toHex(b, at);
  return { stored, ok: platform.hash(algo.name, b.subarray(0, at)) === stored };
}

/** The 32-bit body of a .rev or .mtimes file; throws what the reader should say. */
export function readSide(fs: FileSystem, algo: HashAlgo, path: BStr, magic: "RIDX" | "MTME", count: number, what: string): Uint32Array {
  const b = fs.readFile(path);
  const want = 12 + count * 4 + 2 * algo.rawsz;
  if (b.length < 12 + 2 * algo.rawsz) throw fatal(`${what} file ${path} is too small`);
  if (b.length !== want) throw fatal(`${what} file ${path} is corrupt`);
  let m = "";
  for (let i = 0; i < 4; i++) m += String.fromCharCode(b[i]!);
  if (m !== magic) throw fatal(`${what} file ${path} has unknown signature`);
  if (u32(b, 4) !== 1) throw fatal(`${what} file ${path} has unsupported version ${u32(b, 4)}`);
  if (u32(b, 8) !== 1 && u32(b, 8) !== 2) throw fatal(`${what} file ${path} has unsupported hash id ${u32(b, 8)}`);
  const out = new Uint32Array(count);
  for (let i = 0; i < count; i++) out[i] = u32(b, 12 + i * 4);
  return out;
}

/** Checksum of the first `size` bytes of an open file. */
export function sumFile(ctx: Context, fd: number, size: number, algo: HashAlgo): Oid {
  const h = ctx.platform.createHash(algo.name);
  const buf = new Uint8Array(1 << 20);
  for (let at = 0; at < size; ) {
    const n = ctx.fs.read(fd, buf, 0, Math.min(buf.length, size - at), at);
    if (n === 0) throw fatal("premature end of pack file, some bytes missing");
    h.update(buf.subarray(0, n));
    at += n;
  }
  return h.digest();
}
