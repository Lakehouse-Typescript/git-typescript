import type { FileSystem } from "../platform/types.js";
import { bin, bytesEqual, fromHex, toHex, u32, u64, type BStr } from "../util/bytes.js";
import { chunkOf, readChunks, type Chunk } from "../util/chunks.js";
import { fatal, isMissing } from "../util/errors.js";
import { readOrNull } from "../util/fsutil.js";
import type { HashAlgo, Oid } from "./hash.js";
import { WindowedFile } from "./window.js";

const HEADER = 12;
const SIGNATURE = 0x4d494458;
const LARGE = 0x80000000;

export const MIDX_FILE = "multi-pack-index";
export const MIDX_DIR = "multi-pack-index.d";
export const MIDX_CHAIN = `${MIDX_DIR}/multi-pack-index-chain`;
export const layerFile = (checksum: Oid): string => `${MIDX_DIR}/multi-pack-index-${checksum}.midx`;

export interface MidxHome {
  readonly fs: FileSystem;
  readonly algo: HashAlgo;
  shown(path: BStr): BStr;
  error(message: string): void;
  warning(message: string): void;
}

/**
 * One index for the objects of many packs. In a chain of them, every layer has only
 * the objects that no layer below has; positions count from the lowest layer on.
 */
export class MultiPackIndex {
  /** The layer below. */
  base: MultiPackIndex | null = null;
  readonly version: number;
  readonly count: number;
  /** Names of the .idx files, in the order the file numbers them. */
  readonly packs: BStr[];
  readonly chunks: ReadonlyMap<number, Chunk>;
  private readonly fanout: Uint8Array;
  private readonly names: number;
  private readonly offsets: number;
  private readonly large: Chunk | undefined;

  private constructor(
    readonly home: MidxHome,
    readonly path: BStr,
    readonly file: WindowedFile,
    chunks: Map<number, Chunk>,
  ) {
    const { algo } = home;
    const { rawsz } = algo;
    this.chunks = chunks;
    this.version = file.slice(4, 1)[0]!;
    const need = (name: string, what: string, wrong?: (c: Chunk) => string | null): Chunk => {
      const c = chunkOf(chunks, name);
      const why = c && wrong?.(c);
      if (why) home.error(why);
      if (!c || why) throw fatal(`multi-pack-index required ${what} chunk missing or corrupted`, "OBJECT_CORRUPT");
      return c;
    };
    const names = need("PNAM", "pack-name");
    const fan = need("OIDF", "OID fanout", (c) => (c.size !== 1024 ? "multi-pack-index OID fanout is of the wrong size" : disorder(file.slice(c.at, 1024))));
    this.fanout = file.slice(fan.at, 1024);
    this.count = u32(this.fanout, 1020);
    const { count } = this;
    this.names = need("OIDL", "OID lookup", (c) => (c.size !== count * rawsz ? "multi-pack-index OID lookup chunk is the wrong size" : null)).at;
    this.offsets = need("OOFF", "object offsets", (c) => (c.size !== count * 8 ? "multi-pack-index object offset chunk is the wrong size" : null)).at;
    this.large = chunkOf(chunks, "LOFF");
    this.packs = this.readNames(names, u32(file.slice(8, 4), 0));
  }

  private readNames(c: Chunk, n: number): BStr[] {
    const text = bin(this.file.slice(c.at, c.size));
    const out: BStr[] = [];
    let at = 0;
    for (let i = 0; i < n; i++) {
      const end = text.indexOf("\0", at);
      if (end < 0) throw fatal("multi-pack-index pack-name chunk is too short", "OBJECT_CORRUPT");
      const name = text.slice(at, end);
      const before = out[i - 1];
      if (this.version === 1 && before !== undefined && before >= name) throw fatal(`multi-pack-index pack names out of order: '${before}' before '${name}'`, "OBJECT_CORRUPT");
      out.push(name);
      at = end + 1;
    }
    return out;
  }

  /** Null when there is no such file, or, after a complaint, when it cannot be used. */
  static open(home: MidxHome, path: BStr): MultiPackIndex | null {
    const { algo, fs } = home;
    let file: WindowedFile;
    try {
      file = new WindowedFile(fs, path);
    } catch (e) {
      if (isMissing(e)) return null;
      throw e;
    }
    const refuse = (msg: string): null => {
      home.error(msg);
      file.close();
      return null;
    };
    if (file.size < HEADER + algo.rawsz) return refuse(`multi-pack-index file ${home.shown(path)} is too small`);
    const h = file.slice(0, HEADER);
    const hex = (v: number): string => `0x${v.toString(16).padStart(8, "0")}`;
    if (u32(h, 0) !== SIGNATURE) throw fatal(`multi-pack-index signature ${hex(u32(h, 0))} does not match signature ${hex(SIGNATURE)}`, "OBJECT_CORRUPT");
    if (h[4] !== 1 && h[4] !== 2) throw fatal(`multi-pack-index version ${h[4]} not recognized`, "UNSUPPORTED");
    if (h[5] !== algo.version) return refuse(`multi-pack-index hash version ${h[5]} does not match version ${algo.version}`);
    const chunks = readChunks(file, HEADER, h[6]!, file.size - algo.rawsz);
    return typeof chunks === "string" ? refuse(chunks) : new MultiPackIndex(home, path, file, chunks);
  }

  close(): void {
    this.file.close();
    this.base?.close();
  }

  /** This layer and those below, the lowest first. */
  layers(): MultiPackIndex[] {
    return [...(this.base?.layers() ?? []), this];
  }
  get below(): number {
    return this.base ? this.base.total : 0;
  }
  /** Objects in this layer and all below. */
  get total(): number {
    return this.below + this.count;
  }
  /** The directory its packs are in. */
  get packDir(): BStr {
    const dir = this.path.slice(0, this.path.lastIndexOf("/"));
    return dir.endsWith(`/${MIDX_DIR}`) ? dir.slice(0, -MIDX_DIR.length - 1) : dir;
  }
  get packsBelow(): number {
    return this.base ? this.base.packsBelow + this.base.packs.length : 0;
  }
  get checksum(): Oid {
    return toHex(this.file.slice(this.file.size - this.home.algo.rawsz, this.home.algo.rawsz));
  }

  oidAt(i: number): Oid {
    return toHex(this.rawAt(i));
  }
  rawAt(i: number): Uint8Array {
    const { rawsz } = this.home.algo;
    return this.file.slice(this.names + i * rawsz, rawsz);
  }
  /** Which of `packs` an object is in, and where. */
  entryAt(i: number): { pack: number; offset: number } {
    const b = this.file.slice(this.offsets + i * 8, 8);
    const pack = u32(b, 0);
    if (pack >= this.packs.length) {
      const below = this.packsBelow;
      throw fatal(`bad pack-int-id: ${pack + below} (${below + this.packs.length} total packs)`, "OBJECT_CORRUPT");
    }
    return { pack, offset: this.offsetAt(i) };
  }
  offsetAt(i: number): number {
    const v = u32(this.file.slice(this.offsets + i * 8 + 4, 4), 0);
    if (!this.large || v < LARGE) return v;
    const at = (v - LARGE) * 8;
    if (at + 8 > this.large.size) throw fatal("multi-pack-index large offset out of bounds", "OBJECT_CORRUPT");
    return u64(this.file.slice(this.large.at + at, 8), 0);
  }

  /** The pack that bitmaps start with, null when nothing is known about their order. */
  firstPack(): BStr | null {
    const c = chunkOf(this.chunks, "BTMP");
    if (!c || c.size !== this.packs.length * 8) return null;
    const table = this.file.slice(c.at, c.size);
    let best = -1;
    this.packs.forEach((_, i) => {
      if (u32(table, i * 8 + 4) > 0 && (best < 0 || u32(table, i * 8) < u32(table, best * 8))) best = i;
    });
    return this.packs[best] ?? null;
  }

  /** Position of the first name that does not sort before `want`. */
  private lower(want: Uint8Array): number {
    const first = want[0]!;
    let lo = first === 0 ? 0 : u32(this.fanout, (first - 1) * 4);
    let hi = u32(this.fanout, first * 4);
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const b = this.rawAt(mid);
      let k = 0;
      while (k < want.length && b[k] === want[k]) k++;
      if (k < want.length && b[k]! < want[k]!) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }
  /** Position in this layer alone, or -1. */
  findHere(oid: Oid): number {
    const want = fromHex(oid);
    const i = this.lower(want);
    return i < this.count && bytesEqual(this.rawAt(i), want) ? i : -1;
  }
  /** The layer that has an object, and its place there. */
  find(oid: Oid): { layer: MultiPackIndex; i: number } | null {
    for (let layer: MultiPackIndex | null = this; layer; layer = layer.base) {
      const i = layer.findHere(oid);
      if (i >= 0) return { layer, i };
    }
    return null;
  }
}

/** What is wrong with a table of running counts, or null. */
export function disorder(fan: Uint8Array): string | null {
  for (let i = 0; i < 255; i++) {
    const [a, b] = [u32(fan, i * 4), u32(fan, i * 4 + 4)];
    if (a > b) return `oid fanout out of order: fanout[${i}] = ${a.toString(16)} > ${b.toString(16)} = fanout[${i + 1}]`;
  }
  return null;
}

/** Checksums of the layers of a chain, the lowest first. */
export function readChain(home: MidxHome, dir: BStr): Oid[] {
  const b = readOrNull(home.fs, `${dir}/${MIDX_CHAIN}`);
  if (!b || b.length === 0) return [];
  const { hexsz } = home.algo;
  if (b.length < hexsz + 1) {
    home.warning("multi-pack-index chain file too small");
    return [];
  }
  const out: Oid[] = [];
  const lines = bin(b).split("\n");
  for (let i = 0; i < Math.floor(b.length / (hexsz + 1)); i++) {
    const line = lines[i] ?? "";
    const oid = line.slice(0, hexsz).toLowerCase();
    if (oid.length !== hexsz || !/^[0-9a-f]+$/.test(oid)) {
      home.warning(`invalid multi-pack-index chain: line '${line}' not a hash`);
      break;
    }
    out.push(oid);
  }
  return out;
}

/** The index over the packs in `dir`: the top layer when it is a chain. */
export function openMidx(home: MidxHome, dir: BStr): MultiPackIndex | null {
  const flat = MultiPackIndex.open(home, `${dir}/${MIDX_FILE}`);
  if (flat) return flat;
  let top: MultiPackIndex | null = null;
  for (const checksum of readChain(home, dir)) {
    const layer = MultiPackIndex.open(home, `${dir}/${layerFile(checksum)}`);
    if (!layer) {
      home.warning("unable to find all multi-pack index files");
      break;
    }
    layer.base = top;
    top = layer;
  }
  return top;
}
