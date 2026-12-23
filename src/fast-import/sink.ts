import { applyDelta, DeltaIndex } from "../objects/delta.js";
import type { ObjectType, Oid, RawObject } from "../objects/hash.js";
import { OBJ_OFS_DELTA, TYPE_CODES } from "../objects/pack.js";
import { entryHeader, offsetBytes } from "../packs/entry.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { PackFile } from "./pack-file.js";

/** An object written during this import. */
export interface Stored {
  readonly oid: Oid;
  readonly type: ObjectType;
  /** Number of the pack, counted from 0. */
  readonly pack: number;
  /** Where the compressed data starts and ends. */
  readonly start: number;
  readonly end: number;
  readonly offset: number;
  readonly base: Stored | null;
  readonly depth: number;
}

export interface SinkOptions {
  /** Longest chain of deltas. */
  readonly depth: number;
  /** Start another pack before one would get bigger than this; 0 for no limit. */
  readonly maxPackSize: number;
  /** Packs with up to this many objects are taken apart into single files. */
  readonly unpackLimit: number;
  /** Blobs above this size are never compared with others. */
  readonly bigFile: number;
}

export interface Tally {
  count: number;
  duplicates: number;
  deltas: number;
  attempts: number;
}

/** What may serve as the base of a delta. */
interface Base {
  oid: Oid;
  data: Uint8Array;
}

/** Collects the new objects in packs of its own. */
export class ObjectSink {
  readonly tally: Record<ObjectType, Tally> = { blob: none(), tree: none(), commit: none(), tag: none() };
  /** Number of the current pack. */
  number = 0;
  private readonly made = new Map<Oid, Stored>();
  private pack: PackFile | null = null;
  private inPack: Stored[] = [];
  private lastBlob: (Base & { index: DeltaIndex | null }) | null = null;

  constructor(
    private readonly repo: Repository,
    /** May change until the first object arrives. */
    private readonly o: SinkOptions,
    /** Compression level of zlib. */
    private readonly level: number,
    /** Called when a pack is complete and stays a pack. */
    private readonly onPack: (path: BStr) => void,
  ) {}

  find(oid: Oid): Stored | null {
    return this.made.get(oid) ?? null;
  }

  /** Type of an object of this import or of the repository, null when there is no such object. */
  typeOf(oid: Oid): ObjectType | null {
    return this.made.get(oid)?.type ?? this.repo.odb.tryInfo(oid, false)?.type ?? null;
  }

  read(oid: Oid): RawObject | null {
    const s = this.made.get(oid);
    return s && s.pack === this.number ? { type: s.type, data: this.unpack(s) } : this.repo.odb.tryRead(oid, false);
  }

  private unpack(s: Stored): Uint8Array {
    const chain: Stored[] = [];
    for (let cur: Stored | null = s; cur; cur = cur.base) chain.push(cur);
    const raw = (x: Stored): Uint8Array => this.repo.ctx.platform.zlib.inflate(this.pack!.read(x.start, x.end)).data;
    let data = raw(chain.pop()!);
    while (chain.length) data = applyDelta(data, raw(chain.pop()!));
    return data;
  }

  /** Store an object unless it is there already. A tree can name its previous version. */
  put(type: ObjectType, data: Uint8Array, before: Base | null = null): Oid {
    const oid = this.repo.odb.hash(type, data);
    const t = this.tally[type];
    if (this.made.has(oid) || this.repo.odb.findPacked(oid)) {
      t.duplicates++;
      return oid;
    }
    const big = data.length > this.o.bigFile;
    let made = this.compress(type, data, big ? null : type === "blob" ? this.lastBlob : before);
    if (this.o.maxPackSize > 0 && this.pack && this.inPack.length > 0 && this.pack.size + made.body.length + 60 > this.o.maxPackSize) {
      this.finish();
      if (made.base) made = this.compress(type, data, null);
    }
    this.append(oid, type, data.length, made);
    t.count++;
    if (made.base) t.deltas++;
    if (type === "blob" && !big) this.lastBlob = { oid, data, index: null };
    return oid;
  }

  private compress(type: ObjectType, data: Uint8Array, near: (Base & { index?: DeltaIndex | null }) | null): { body: Uint8Array; base: Stored | null; size: number } {
    const { zlib } = this.repo.ctx.platform;
    const { rawsz } = this.repo.algo;
    const base = near && data.length > rawsz ? (this.made.get(near.oid) ?? null) : null;
    if (near && base && base.pack === this.number && base.depth < this.o.depth) {
      this.tally[type].attempts++;
      const index = near.index ?? new DeltaIndex(near.data);
      if (near.index === null) near.index = index;
      const delta = index.encode(data, data.length - rawsz);
      if (delta) return { body: zlib.deflate(delta, this.level), base, size: delta.length };
    }
    return { body: zlib.deflate(data, this.level), base: null, size: data.length };
  }

  private append(oid: Oid, type: ObjectType, full: number, x: { body: Uint8Array; base: Stored | null; size: number }): void {
    const { zlib } = this.repo.ctx.platform;
    const pack = (this.pack ??= new PackFile(this.repo));
    const offset = pack.size;
    const head = entryHeader(x.base ? OBJ_OFS_DELTA : TYPE_CODES[type], x.base ? x.size : full);
    pack.write(head);
    let crc = zlib.crc32(head);
    if (x.base) {
      const ref = offsetBytes(offset - x.base.offset);
      pack.write(ref);
      crc = zlib.crc32(ref, crc);
    }
    const start = pack.size;
    pack.write(x.body);
    pack.rows.push({ oid, offset, crc: zlib.crc32(x.body, crc) });
    const s: Stored = { oid, type, pack: this.number, start, end: pack.size, offset, base: x.base, depth: x.base ? x.base.depth + 1 : 0 };
    this.made.set(oid, s);
    this.inPack.push(s);
  }

  /** End the current pack, so that everything written so far is part of the repository. */
  finish(): void {
    const { pack } = this;
    if (!pack) return;
    if (this.inPack.length <= this.o.unpackLimit) {
      for (const s of this.inPack) this.repo.odb.write(s.type, this.unpack(s));
      pack.discard();
    } else {
      const path = pack.install();
      this.repo.odb.refresh();
      this.onPack(path);
    }
    this.pack = null;
    this.inPack = [];
    this.lastBlob = null;
    this.number++;
  }
}

function none(): Tally {
  return { count: 0, duplicates: 0, deltas: 0, attempts: 0 };
}
