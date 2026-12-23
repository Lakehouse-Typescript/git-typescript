import type { FileSystem } from "../platform/types.js";
import type { HashAlgo, Oid } from "../objects/hash.js";
import { disorder } from "../objects/midx.js";
import { WindowedFile } from "../objects/window.js";
import { toHex, u32, type BStr } from "../util/bytes.js";
import { chunkOf, readChunks, type Chunk } from "../util/chunks.js";
import { fatal, isErrno, isMissing } from "../util/errors.js";
import type { BloomSettings } from "./bloom.js";

export const GRAPH_SIGNATURE = 0x43475048;
export const HEADER = 8;
const FANOUT = 1024;
const TOC_ROW = 12;
/** Fanout, lookup and commit data are always there. */
const LEAST_CHUNKS = 3;
export const NO_PARENT = 0x70000000;
export const MORE_PARENTS = 0x80000000;
/** Set on a date offset that is a row of the overflow chunk. */
export const OVERFLOW = 0x80000000;
export const BLOOM_HEADER = 12;

export interface GraphHome {
  readonly fs: FileSystem;
  readonly algo: HashAlgo;
  error(message: string): void;
  warning(message: string): void;
}

/** What a reader wants beyond the links between commits. */
export interface GraphWants {
  dates: boolean;
  blooms: boolean;
}

const hex = (n: number): string => n.toString(16).toUpperCase();

/**
 * One commit-graph file. In a chain of them a layer numbers its commits after
 * those of all layers below, and has none of theirs.
 */
export class GraphLayer {
  base: GraphLayer | null = null;
  /** Commits in the layers below. */
  below = 0;
  readonly count: number;
  /** Offsets for corrected dates are there and usable. */
  readonly dated: boolean;
  /** How its Bloom filters were made; null when there are none to use. */
  bloom: BloomSettings | null = null;
  private readonly fanout: Uint8Array;
  private readonly names: number;
  private readonly rows: number;
  private readonly rowSize: number;
  private readonly offsets: Chunk | undefined;
  private readonly overflow: Chunk | undefined;
  private readonly edges: Chunk | undefined;
  readonly bases: Chunk | undefined;
  private bloomIndex: Chunk | null = null;
  private bloomData: Chunk | null = null;

  given: Oid | null = null;

  private constructor(
    readonly home: GraphHome,
    readonly path: BStr,
    readonly file: WindowedFile,
    /** Kept as they are in the file, for whoever wants to list them. */
    readonly chunks: ReadonlyMap<number, Chunk>,
    parts: { fan: Uint8Array; names: number; rows: number },
    wants: GraphWants,
  ) {
    const { rawsz } = home.algo;
    this.fanout = parts.fan;
    this.count = u32(parts.fan, FANOUT - 4);
    this.names = parts.names;
    this.rows = parts.rows;
    this.rowSize = rawsz + 16;
    this.offsets = wants.dates ? chunkOf(chunks, "GDA2") : undefined;
    if (this.offsets && Math.floor(this.offsets.size / 4) !== this.count) {
      home.error("commit-graph generations chunk is wrong size");
      this.offsets = undefined;
    }
    this.dated = this.offsets !== undefined;
    this.overflow = chunkOf(chunks, "GDO2");
    this.edges = chunkOf(chunks, "EDGE");
    this.bases = chunkOf(chunks, "BASE");
    if (wants.blooms) this.openBlooms();
  }

  private openBlooms(): void {
    const { home, chunks } = this;
    const index = chunkOf(chunks, "BIDX");
    const data = chunkOf(chunks, "BDAT");
    if (index && Math.floor(index.size / 4) !== this.count) {
      home.warning("commit-graph changed-path index chunk is too small");
      return;
    }
    if (data && data.size < BLOOM_HEADER) {
      home.warning(`ignoring too-small changed-path chunk (${data.size} < ${BLOOM_HEADER}) in commit-graph file`);
      return;
    }
    if (!index || !data) return;
    const h = this.file.slice(data.at, BLOOM_HEADER);
    this.bloomIndex = index;
    this.bloomData = data;
    this.bloom = { version: u32(h, 0), hashes: u32(h, 4), bits: u32(h, 8) };
  }

  /** Null when there is no such file, or, after a complaint, when it cannot be used. */
  static open(home: GraphHome, path: BStr, wants: GraphWants): GraphLayer | null {
    const { fs, algo } = home;
    let file: WindowedFile;
    try {
      file = new WindowedFile(fs, path);
    } catch (e) {
      if (isMissing(e) || isErrno(e, "EACCES")) return null;
      throw e;
    }
    const refuse = (...why: string[]): null => {
      for (const w of why) home.error(w);
      file.close();
      return null;
    };
    if (file.size < HEADER + (LEAST_CHUNKS + 1) * TOC_ROW + FANOUT + algo.rawsz) return refuse("commit-graph file is too small");
    const h = file.slice(0, HEADER);
    if (u32(h, 0) !== GRAPH_SIGNATURE) return refuse(`commit-graph signature ${hex(u32(h, 0))} does not match signature ${hex(GRAPH_SIGNATURE)}`);
    if (h[4] !== 1) return refuse(`commit-graph version ${hex(h[4]!)} does not match version 1`);
    if (h[5] !== algo.version) return refuse(`commit-graph hash version ${hex(h[5]!)} does not match version ${hex(algo.version)}`);
    const n = h[6]!;
    if (file.size < HEADER + (n + 1) * TOC_ROW + FANOUT + algo.rawsz) return refuse(`commit-graph file is too small to hold ${n} chunks`);
    const chunks = readChunks(file, HEADER, n, file.size - algo.rawsz, 1);
    if (typeof chunks === "string") return refuse(chunks);

    const lacking = (what: string): string => `commit-graph required ${what} chunk missing or corrupted`;
    const fan = chunkOf(chunks, "OIDF");
    if (!fan) return refuse(lacking("OID fanout"));
    if (fan.size !== FANOUT) return refuse("commit-graph oid fanout chunk is wrong size", lacking("OID fanout"));
    const fanout = file.slice(fan.at, FANOUT);
    if (disorder(fanout) !== null) return refuse("commit-graph fanout values out of order", lacking("OID fanout"));
    const count = u32(fanout, FANOUT - 4);
    const names = chunkOf(chunks, "OIDL");
    if (!names) return refuse(lacking("OID lookup"));
    if (Math.floor(names.size / algo.rawsz) !== count) return refuse("commit-graph OID lookup chunk is the wrong size", lacking("OID lookup"));
    const rows = chunkOf(chunks, "CDAT");
    if (!rows) return refuse(lacking("commit data"));
    if (Math.floor(rows.size / (algo.rawsz + 16)) !== count) return refuse("commit-graph commit data chunk is wrong size", lacking("commit data"));
    return new GraphLayer(home, path, file, chunks, { fan: fanout, names: names.at, rows: rows.at }, wants);
  }

  close(): void {
    this.file.close();
  }

  get checksum(): Oid {
    const { rawsz } = this.home.algo;
    return toHex(this.file.slice(this.file.size - rawsz, rawsz));
  }
  /** What a chain calls it, which is the checksum unless something is wrong. */
  get name(): Oid {
    return this.given ?? this.checksum;
  }

  fan(i: number): number {
    return u32(this.fanout, i * 4);
  }

  /** Position in this layer, or -1. */
  find(raw: Uint8Array): number {
    const first = raw[0]!;
    let lo = first ? this.fan(first - 1) : 0;
    let hi = this.fan(first);
    const n = raw.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const b = this.rawAt(mid);
      let d = 0;
      for (let i = 1; i < n && d === 0; i++) d = raw[i]! - b[i]!;
      if (d === 0) return mid;
      if (d < 0) hi = mid;
      else lo = mid + 1;
    }
    return -1;
  }
  rawAt(i: number): Uint8Array {
    const { rawsz } = this.home.algo;
    return this.file.slice(this.names + i * rawsz, rawsz);
  }
  oidAt(i: number): Oid {
    return toHex(this.rawAt(i));
  }

  /** Tree, two parent fields, level and date of a commit, as stored. */
  row(i: number): Uint8Array {
    return this.file.slice(this.rows + i * this.rowSize, this.rowSize);
  }
  /** Entry `i` of the list of further parents; null when the list ends before it. */
  edge(i: number): number | null {
    const { edges } = this;
    return edges && (i + 1) * 4 <= edges.size ? u32(this.file.slice(edges.at + i * 4, 4), 0) : null;
  }
  /** By how much the corrected date of a commit is ahead of its own. */
  dateOffset(i: number): number {
    const v = u32(this.file.slice(this.offsets!.at + i * 4, 4), 0);
    if (v < OVERFLOW) return v;
    const { overflow } = this;
    const at = (v - OVERFLOW) * 8;
    if (!overflow) throw fatal("commit-graph requires overflow generation data but has none", "OBJECT_CORRUPT");
    if (at + 8 > overflow.size) throw fatal("commit-graph overflow generation data is too small", "OBJECT_CORRUPT");
    const b = this.file.slice(overflow.at + at, 8);
    return u32(b, 0) * 0x100000000 + u32(b, 4);
  }

  /** The Bloom filter of a commit; null when it has none that makes sense, empty when it was left out. */
  filter(i: number): Uint8Array | null {
    const { bloomIndex, bloomData, home, path } = this;
    if (!bloomIndex || !bloomData || !this.bloom) return null;
    const size = bloomData.size;
    const offset = (k: number): number | null => {
      const v = u32(this.file.slice(bloomIndex.at + k * 4, 4), 0);
      if (v <= size - BLOOM_HEADER) return v;
      home.warning(`ignoring out-of-range offset (${v}) for changed-path filter at pos ${k} of ${path} (chunk size: ${size})`);
      return null;
    };
    const end = offset(i);
    if (end === null) return null;
    const start = i ? offset(i - 1) : 0;
    if (start === null) return null;
    if (end < start) {
      home.warning(`ignoring decreasing changed-path index offsets (${start} > ${end}) for positions ${i - 1} and ${i} of ${path}`);
      return null;
    }
    return this.file.slice(bloomData.at + BLOOM_HEADER + start, end - start);
  }
  dropBlooms(): void {
    this.bloom = null;
  }
}
