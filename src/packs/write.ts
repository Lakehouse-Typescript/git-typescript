import { OBJ_OFS_DELTA, OBJ_REF_DELTA } from "../objects/pack.js";
import type { ObjectType, Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { fromHex, putU32, type BStr } from "../util/bytes.js";
import { DeltaIndex } from "../objects/delta.js";
import { readItem } from "./delta-search.js";
import { Outsiders } from "./outsiders.js";
import { entryHeader, offsetBytes } from "./entry.js";
import { PackPlan, type PackItem, type PlanOptions } from "./plan.js";

/** Output is handed on in blocks of about this size. */
const BLOCK = 1 << 17;

/** Collects small pieces, counts them and keeps the checksum. */
export class PackOutput {
  private readonly hasher;
  private buf = new Uint8Array(BLOCK);
  private fill = 0;
  /** Bytes written so far. */
  size = 0;
  constructor(
    repo: Repository,
    private readonly emit: (chunk: Uint8Array) => void,
  ) {
    this.hasher = repo.ctx.platform.createHash(repo.algo.name);
  }

  write(b: Uint8Array): void {
    this.size += b.length;
    if (this.fill + b.length > BLOCK) {
      this.flush();
      if (b.length >= BLOCK) {
        this.hasher.update(b);
        this.emit(b);
        return;
      }
    }
    this.buf.set(b, this.fill);
    this.fill += b.length;
  }

  private flush(): void {
    if (this.fill === 0) return;
    const b = this.buf.subarray(0, this.fill);
    this.hasher.update(b);
    this.emit(b);
    // The receiver may keep what it was given.
    this.buf = new Uint8Array(BLOCK);
    this.fill = 0;
  }

  header(count: number): void {
    const b = new Uint8Array(12);
    putU32(b, 0, 0x5041434b);
    putU32(b, 4, 2);
    putU32(b, 8, count);
    this.write(b);
  }

  /** Append the checksum and return it. */
  finish(): Oid {
    this.flush();
    const sum = this.hasher.digest();
    this.emit(fromHex(sum));
    this.size += sum.length / 2;
    return sum;
  }
}

export interface WriteOptions {
  ofsDelta?: boolean;
  level?: number;
  reuseObject?: boolean;
}

/** Writes the objects of a plan, each after the one it is based on. */
export class PackWriter {
  written = 0;
  deltas = 0;
  reused = 0;
  reusedDeltas = 0;
  /** Number of the output file being written. */
  file = 0;

  constructor(
    readonly repo: Repository,
    readonly o: WriteOptions = {},
  ) {}

  /** The bases of `it` that still have to be written, furthest first, then `it`. */
  family(it: PackItem): PackItem[] {
    const out: PackItem[] = [];
    for (let cur: PackItem | null = it; cur && cur.at < 0 && !cur.outside; cur = cur.base) out.push(cur);
    return out.reverse();
  }

  /** Write one object; false, and nothing written, when the pack would grow beyond `limit`. */
  put(out: PackOutput, it: PackItem, limit?: number): boolean {
    if (it.at >= 0) return true;
    it.at = out.size;
    it.file = this.file;
    const before = [this.deltas, this.reused, this.reusedDeltas] as const;
    const base = it.base && (it.base.outside || (it.base.at >= 0 && it.base.file === this.file)) ? it.base : null;
    const body = this.body(it, base);
    let head: Uint8Array;
    if (base) {
      const ofs = !base.outside && this.o.ofsDelta === true;
      const h = entryHeader(ofs ? OBJ_OFS_DELTA : OBJ_REF_DELTA, it.deltaSize);
      const ref = ofs ? offsetBytes(it.at - base.at) : fromHex(base.oid);
      head = new Uint8Array(h.length + ref.length);
      head.set(h);
      head.set(ref, h.length);
      this.deltas++;
    } else {
      head = entryHeader(it.type, it.size);
    }
    const { zlib } = this.repo.ctx.platform;
    if (limit && out.size + head.length + body.length + this.repo.algo.rawsz > limit) {
      it.at = -1;
      [this.deltas, this.reused, this.reusedDeltas] = before;
      return false;
    }
    it.crc = zlib.crc32(body, zlib.crc32(head));
    out.write(head);
    out.write(body);
    it.delta = null;
    this.written++;
    return true;
  }

  private body(it: PackItem, base: PackItem | null): Uint8Array {
    const { zlib } = this.repo.ctx.platform;
    const { odb } = this.repo;
    if (this.o.reuseObject !== false && it.pack && !it.pack.bad.has(it.offset) && (it.reused ? base !== null : !base)) {
      const b = this.stored(it, base !== null);
      if (b) {
        this.reused++;
        if (base) this.reusedDeltas++;
        return b;
      }
    }
    if (base) {
      if (it.reused) return this.redo(it, base);
      const delta = it.delta ?? new DeltaIndex(readItem(odb, base)).encode(readItem(odb, it))!;
      return zlib.deflate(delta, this.o.level);
    }
    const data = readItem(odb, it);
    it.size = data.length;
    return zlib.deflate(data, this.o.level);
  }

  /** The stored copy of a delta is damaged: make a new one from sound copies. */
  private redo(it: PackItem, base: PackItem): Uint8Array {
    const { odb } = this.repo;
    const d = new DeltaIndex(readItem(odb, base)).encode(readItem(odb, it))!;
    it.deltaSize = d.length;
    return this.repo.ctx.platform.zlib.deflate(d, this.o.level);
  }

  /** Compressed data straight from a pack, or null when it is of the wrong kind or damaged. */
  private stored(it: PackItem, delta: boolean): Uint8Array | null {
    const pack = it.pack!;
    const e = pack.entry(it.offset);
    if ((e.code === OBJ_OFS_DELTA || e.code === OBJ_REF_DELTA) !== delta) return null;
    const { index } = pack;
    const row = pack.orderOf(it.offset);
    const raw = pack.file.slice(it.offset, pack.endOf(it.offset) - it.offset);
    const crc = index.crcAt(pack.order().positions[row]!);
    if (crc !== null) {
      if (this.repo.ctx.platform.zlib.crc32(raw) !== crc) {
        this.repo.ctx.error(`bad packed object CRC for ${it.oid}`);
        pack.bad.add(it.offset);
        return null;
      }
    } else if (pack.inflate(e).length !== e.size) {
      return null;
    }
    return raw.subarray(e.dataAt - it.offset);
  }
}

const TAG = 4;
const COMMIT = 1;
const TREE = 2;

/** Commits and tags in the order given, which is newest first, then trees, then blobs with their deltas. */
export function writingOrder(items: readonly PackItem[]): PackItem[] {
  const history: PackItem[] = [];
  const trees: PackItem[] = [];
  const blobs: PackItem[] = [];
  for (const i of items) (i.type === COMMIT || i.type === TAG ? history : i.type === TREE ? trees : blobs).push(i);
  return [...history, ...trees, ...blobs];
}

export interface PackInput {
  oid: Oid;
  type?: ObjectType;
  /** Path, used to line up likely delta partners. */
  path?: BStr;
}
export interface PackWriteOptions extends WriteOptions, Pick<PlanOptions, "window" | "windowMemory" | "depth"> {
  thin?: boolean;
  /** Objects the receiver has (commits or trees), usable as delta bases of a thin pack. */
  have?: readonly Oid[];
  reuse?: boolean;
  onProgress?: (stage: "Counting" | "Compressing" | "Writing", done: number, total: number) => void;
}

/** Send a pack of the given objects to `emit`; returns its checksum. */
export function writePack(repo: Repository, objects: Iterable<PackInput>, emit: (chunk: Uint8Array) => void, o: PackWriteOptions = {}): Oid {
  const plan = new PackPlan(repo, {
    window: o.window,
    windowMemory: o.windowMemory,
    depth: o.depth,
    reuseDelta: o.reuse,
    onProgress: (done, total) => o.onProgress?.("Compressing", done, total),
  });
  const known = o.thin && o.have?.length ? new Outsiders(repo, plan) : null;
  for (const oid of known ? o.have! : []) known!.root(oid);
  let n = 0;
  for (const i of objects) {
    known?.near(i.path ?? "");
    plan.add(i.oid, i.type ?? null, i.path);
    o.onProgress?.("Counting", ++n, 0);
  }
  plan.examine();
  plan.compress();
  const w = new PackWriter(repo, o);
  const out = new PackOutput(repo, emit);
  out.header(plan.items.length);
  for (const it of writingOrder(plan.items)) {
    for (const i of w.family(it)) w.put(out, i);
    o.onProgress?.("Writing", w.written, plan.items.length);
  }
  return out.finish();
}
