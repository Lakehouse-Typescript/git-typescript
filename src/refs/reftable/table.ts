import { isNullOid, type HashAlgo, type Oid } from "../../objects/hash.js";
import type { Zlib } from "../../platform/types.js";
import { bin, ByteWriter, fromHex, toHex, u16, u32, u64, unbin, type BStr } from "../../util/bytes.js";
import { GitError } from "../../util/errors.js";
import { cleanReflogMessage, type RawRef, type ReflogEntry } from "../backend.js";
import { Block, BlockWriter, damaged, type BlockReader, type BlockType, type Cursor, type SkipValue } from "./block.js";

/** One reftable: an immutable file with some refs and logs, sorted by name. */

export interface StoredRef {
  name: BStr;
  /** Number of the change that made it. */
  index: number;
  /** null: deleted, whatever older tables say. */
  value: RawRef | null;
  /** Object behind an annotated tag. */
  peeled?: Oid | null;
}
export interface StoredLog {
  name: BStr;
  index: number;
  /** null: deleted. Two null ids stand for a log without entries. */
  entry: ReflogEntry | null;
}

export interface TableOptions {
  algo: HashAlgo;
  zlib: Zlib;
  blockSize: number;
  restartInterval: number;
  indexObjects: boolean;
}

const MAGIC = "REFT";
/** An index is only worth it for more blocks than this. */
const PLAIN_BLOCKS = 3;
const FEW_POSITIONS = 7;
const MIN_OBJECT_KEY = 2;

const HASH_IDS: Record<HashAlgo["name"], BStr> = { sha1: "sha1", sha256: "s256" };
/** What the footer has after a copy of the header: five places in the file and a checksum. */
const FOOTER_EXTRA = 44;

const headerSize = (algo: HashAlgo): number => (algo.name === "sha1" ? 24 : 28);
/** What even an empty table takes, which says nothing about its contents. */
export const fixedSize = (algo: HashAlgo): number => 2 * headerSize(algo) + FOOTER_EXTRA - 1;

/** Logs are sorted by name, the newest entry first. */
export function logKey(name: BStr, index: number): BStr {
  const w = new ByteWriter(8).u32(0xffffffff - Math.floor(index / 0x100000000)).u32(0xffffffff - (index >>> 0));
  return `${name}\0${bin(w.view())}`;
}
function splitLogKey(key: BStr): { name: BStr; index: number } {
  const at = key.length - 9;
  if (at < 0 || key[at] !== "\0") throw damaged();
  const b = unbin(key.slice(at + 1));
  return { name: key.slice(0, at), index: (0xffffffff - u32(b, 0)) * 0x100000000 + (0xffffffff - u32(b, 4)) };
}

interface Section {
  start: number;
  index: number;
}

export class TableWriter {
  private readonly out: ByteWriter;
  private readonly header: Uint8Array;
  private block: BlockWriter | null = null;
  /** The blocks of the section being written, by their last keys. */
  private blocks: { key: BStr; at: number }[] = [];
  /** Zeros that belong before the next block of refs, objects or an index. */
  private padding = 0;
  private readonly objects = new Map<Oid, number[]>();
  private section: "refs" | "logs" = "refs";
  private refIndex = 0;
  private objectSection: Section = { start: 0, index: 0 };
  private objectKeySize = 0;
  private logStart = 0;
  empty = true;

  constructor(
    private readonly o: TableOptions,
    /** Numbers of the changes in here. */
    private readonly min: number,
    max: number,
  ) {
    const { algo, blockSize } = o;
    const w = new ByteWriter(headerSize(algo)).str(MAGIC).byte(algo.name === "sha1" ? 1 : 2);
    w.byte(blockSize >>> 16).u16(blockSize & 0xffff).u64(min).u64(max);
    if (algo.name !== "sha1") w.str(HASH_IDS[algo.name]);
    this.header = w.done();
    this.out = new ByteWriter(this.header.length + 256).bytes(this.header);
  }

  /** Refs come first, sorted by name. */
  ref(r: StoredRef): void {
    const w = new ByteWriter(64).varint(r.index - this.min);
    let kind = 0;
    if (r.value?.oid !== undefined) {
      kind = r.peeled ? 2 : 1;
      w.hex(r.value.oid);
      if (r.peeled) w.hex(r.peeled);
    } else if (r.value) {
      kind = 3;
      w.varint(r.value.symref!.length).str(r.value.symref!);
    }
    this.add("r", r.name, kind, w.view());
    if (!this.o.indexObjects || kind === 0 || kind === 3) return;
    const at = this.blockStart();
    for (const oid of kind === 2 ? [r.value!.oid!, r.peeled!] : [r.value!.oid!]) {
      const places = this.objects.get(oid);
      if (!places) this.objects.set(oid, [at]);
      else if (places[places.length - 1] !== at) places.push(at);
    }
  }

  /** Logs come second, sorted by their keys. */
  log(l: StoredLog): void {
    const { entry } = l;
    const w = new ByteWriter(256);
    if (entry) {
      const who = /^([^]*?) ?<([^]*)>$/.exec(entry.who);
      const name = who ? who[1]! : entry.who;
      const mail = who ? who[2]! : "";
      const message = isMarker(entry) && entry.who === "" ? "" : cleanReflogMessage(entry.message).slice(0, this.o.blockSize >> 1) + "\n";
      w.hex(entry.old).hex(entry.new).varint(name.length).str(name).varint(mail.length).str(mail);
      w.varint(entry.time).u16(entry.tz & 0xffff).varint(message.length).str(message);
    }
    this.logRecord(logKey(l.name, l.index), entry ? 1 : 0, w.view());
  }
  logRecord(key: BStr, kind: number, value: Uint8Array): void {
    if (this.section === "refs") {
      this.finishRefs();
      if (!this.first) this.logStart = this.out.length;
    }
    this.add("g", key, kind, value);
  }

  finish(): Uint8Array {
    if (this.section === "refs") this.finishRefs();
    const logIndex = this.finishSection();
    const { out, o } = this;
    const footer = new ByteWriter(headerSize(o.algo) + FOOTER_EXTRA).bytes(this.header).u64(this.refIndex);
    footer.u64(this.objectSection.start * 32 + this.objectKeySize).u64(this.objectSection.index).u64(this.logStart).u64(logIndex);
    return out.bytes(footer.view()).u32(o.zlib.crc32(footer.view())).done();
  }

  /** Where the block being filled begins; the first one includes the header of the file. */
  private blockStart(): number {
    return this.first ? 0 : this.out.length + (this.block?.type === "g" ? 0 : this.padding);
  }
  private get first(): boolean {
    return this.out.length === this.header.length;
  }

  private open(type: BlockType): BlockWriter {
    return (this.block = new BlockWriter(type, this.o.blockSize, this.o.restartInterval, this.first ? this.header.length : 0));
  }

  private add(type: BlockType, key: BStr, kind: number, value: Uint8Array): void {
    this.empty = false;
    if ((this.block ?? this.open(type)).add(key, kind, value)) return;
    this.flush();
    if (!this.open(type).add(key, kind, value)) throw new GitError("INVALID_ARGUMENT", "entry too large");
  }

  /** Write the block that was being filled. */
  private flush(): void {
    const { block, out } = this;
    if (!block || block.empty) return;
    const at = this.blockStart();
    const data = block.finish();
    this.blocks.push({ key: block.lastKey, at });
    if (block.type === "g") {
      out.bytes(data.subarray(0, 4)).bytes(this.o.zlib.deflate(data.subarray(4), 9));
      this.padding = 0;
    } else {
      if (this.padding) out.bytes(new Uint8Array(this.padding));
      out.bytes(data);
      this.padding = this.o.blockSize - data.length - (at === 0 ? this.header.length : 0);
    }
    this.block = null;
  }

  /** Write the last block and the index of a section. Returns where the index is, 0 for none. */
  private finishSection(): number {
    this.flush();
    let start = 0;
    while (this.blocks.length > PLAIN_BLOCKS) {
      const below = this.blocks;
      this.blocks = [];
      start = this.out.length + this.padding;
      for (const b of below) this.add("i", b.key, 0, new ByteWriter(8).varint(b.at).view());
      this.flush();
    }
    this.blocks = [];
    return start;
  }

  private finishRefs(): void {
    this.refIndex = this.finishSection();
    if (this.refIndex) this.writeObjects();
    this.section = "logs";
  }

  /** For each object the blocks with refs to it, under the shortest key that tells the objects apart. */
  private writeObjects(): void {
    const oids = [...this.objects.keys()].sort();
    if (!oids.length) return;
    let digits = 0;
    for (let i = 1; i < oids.length; i++) {
      let n = 0;
      while (oids[i]![n] === oids[i - 1]![n]) n++;
      if (n > digits) digits = n;
    }
    this.objectKeySize = Math.max(MIN_OBJECT_KEY, (digits >> 1) + 1);
    this.objectSection.start = this.out.length + this.padding;
    for (const oid of oids) {
      const places = this.objects.get(oid)!;
      const few = places.length <= FEW_POSITIONS;
      const w = new ByteWriter(16);
      if (!few) w.varint(places.length);
      places.forEach((at, i) => w.varint(i ? at - places[i - 1]! : at));
      const key = bin(fromHex(oid.slice(0, 2 * this.objectKeySize)));
      if ((this.block ?? this.open("o")).add(key, few ? places.length : 0, w.view())) continue;
      this.flush();
      // An object with too many refs for one block is only noted as having some.
      if (!this.open("o").add(key, few ? places.length : 0, w.view())) this.block!.add(key, 0, new ByteWriter(1).varint(0).view());
    }
    this.objectSection.index = this.finishSection();
  }
}

/** Where a kind of record is in the file, and the topmost level of its index. */
interface ReadSection extends Section {
  end: number;
  indexEnd: number;
}
const NOTHING: ReadSection = { start: 0, end: 0, index: 0, indexEnd: 0 };

/** A log block that was unpacked, and where the next one starts. */
interface Unpacked {
  block: Block;
  next: number;
}
/** Unpacked log blocks to keep for the next question. */
const KEEP_BLOCKS = 32;

const skipIndex = (c: Cursor): void => void c.varint();

export class Table {
  readonly min: number;
  readonly max: number;
  private readonly blockSize: number;
  private readonly header: number;
  private readonly refSection: ReadSection;
  private readonly logSection: ReadSection;
  private readonly unpacked = new Map<number, Unpacked>();

  constructor(
    readonly name: BStr,
    private readonly data: Uint8Array,
    private readonly o: Pick<TableOptions, "algo" | "zlib">,
  ) {
    const { algo, zlib } = o;
    if (data.length < 24 || bin(data, 0, 4) !== MAGIC) throw damaged();
    const header = data[4] === 1 ? 24 : 28;
    const foot = data.length - header - FOOTER_EXTRA;
    if (foot < header || data[4]! > 2 || (data[4] === 1 ? "sha1" : bin(data, 24, 28)) !== HASH_IDS[algo.name]) throw damaged();
    if (bin(data, 0, header) !== bin(data, foot, foot + header)) throw damaged();
    if (zlib.crc32(data.subarray(foot, data.length - 4)) !== u32(data, data.length - 4)) throw damaged();
    this.header = header;
    this.blockSize = data[5]! * 65536 + u16(data, 6);
    this.min = u64(data, 8);
    this.max = u64(data, 16);
    const [refIndex, objects, , logs, logIndex] = [0, 1, 2, 3, 4].map((i) => u64(data, foot + header + 8 * i)) as [number, number, number, number, number];
    const objectStart = Math.floor(objects / 32);
    if (Math.max(refIndex, objectStart, logs, logIndex) > foot) throw damaged();
    const first = foot > header ? this.typeAt(0) : "";
    const behind = objectStart || logs || foot;
    this.refSection = first === "r" ? { start: 0, end: refIndex || behind, index: refIndex, indexEnd: behind } : NOTHING;
    this.logSection = first === "g" || logs ? { start: logs, end: logIndex || foot, index: logIndex, indexEnd: foot } : NOTHING;
  }

  get size(): number {
    return this.data.length;
  }

  private plain(at: number): Block {
    const { data } = this;
    const start = at === 0 ? this.header : at;
    if (start + 4 > data.length) throw damaged();
    const length = data[start + 1]! * 65536 + u16(data, start + 2);
    return new Block(data.subarray(at, at + length), start - at, length);
  }
  private after(at: number, b: Block): number {
    const next = at + b.length;
    return this.data[next] === 0 && this.blockSize ? at + this.blockSize : next;
  }

  private logBlock(at: number): Unpacked {
    let u = this.unpacked.get(at);
    if (u) return u;
    const { data } = this;
    const start = at === 0 ? this.header : 0;
    const body = at + start + 4;
    if (data[at + start] !== 0x67) throw damaged();
    const length = data[at + start + 1]! * 65536 + u16(data, at + start + 2);
    let raw;
    try {
      raw = this.o.zlib.inflate(data.subarray(body), length - start - 4);
    } catch {
      throw damaged();
    }
    const whole = new Uint8Array(start + 4 + raw.data.length);
    whole.set(data.subarray(at, body));
    whole.set(raw.data, start + 4);
    u = { block: new Block(whole, start, length), next: body + raw.consumed };
    if (this.unpacked.size >= KEEP_BLOCKS) this.unpacked.clear();
    this.unpacked.set(at, u);
    return u;
  }

  private typeAt(at: number): BStr {
    return String.fromCharCode(this.data[at === 0 ? this.header : at] ?? 0);
  }

  /** Follow an index to the block where `key` is or would be; null when that is behind the last one. */
  private seek(s: { index: number; indexEnd: number }, key: BStr): number | null {
    let at = s.index;
    while (at < s.indexEnd) {
      const b = this.plain(at);
      if (b.type !== "i") throw damaged();
      const r = b.read(key, skipIndex);
      if (!r.next()) {
        at = this.after(at, b);
        continue;
      }
      const below = r.value.varint();
      if (below >= at) throw damaged();
      at = below;
      if (this.typeAt(at) !== "i") return at;
    }
    return null;
  }

  /** Refs from a name on. */
  refs(from: BStr): Records {
    return new Records(this, this.refSection, "r", from, (c, kind) => this.skipRef(c, kind));
  }
  /** Log entries from a key on. */
  logs(from: BStr): Records {
    return new Records(this, this.logSection, "g", from, (c, kind) => this.skipLog(c, kind));
  }

  /** The block at a place of a section, and the place after it. */
  block(at: number, type: BlockType): Unpacked {
    if (type === "g") return this.logBlock(at);
    const block = this.plain(at);
    if (block.type !== type) throw damaged();
    return { block, next: this.after(at, block) };
  }

  /** Where to start reading for a key. */
  first(s: ReadSection, key: BStr): number {
    return s.index && key !== "" ? this.seek(s, key) ?? s.end : s.start;
  }

  private oid(c: Cursor): Oid {
    const at = c.take(this.o.algo.rawsz);
    return toHex(c.data, at, at + this.o.algo.rawsz);
  }

  private skipRef(c: Cursor, kind: number): void {
    c.varint();
    if (kind === 1 || kind === 2) c.take(kind * this.o.algo.rawsz);
    else if (kind === 3) c.take(c.varint());
    else if (kind !== 0) throw damaged();
  }
  ref(r: Records): StoredRef {
    const c = r.value;
    const name = r.key;
    const index = this.min + c.varint();
    switch (r.kind) {
      case 0: return { name, index, value: null };
      case 1: return { name, index, value: { oid: this.oid(c) }, peeled: null };
      case 2: return { name, index, value: { oid: this.oid(c) }, peeled: this.oid(c) };
      case 3: return { name, index, value: { symref: c.text(c.varint()) } };
      default: throw damaged();
    }
  }

  private skipLog(c: Cursor, kind: number): void {
    if (kind === 0) return;
    if (kind !== 1) throw damaged();
    c.take(2 * this.o.algo.rawsz);
    c.take(c.varint());
    c.take(c.varint());
    c.varint();
    c.take(2);
    c.take(c.varint());
  }
  log(r: Records): StoredLog {
    return { ...splitLogKey(r.key), entry: r.kind === 0 ? null : this.entry(r) };
  }
  private entry(r: Records): ReflogEntry {
    const c = r.value;
    const [old, now] = [this.oid(c), this.oid(c)];
    const name = c.text(c.varint());
    const mail = c.text(c.varint());
    const time = c.varint();
    const tz = u16(c.data, c.take(2));
    const message = c.text(c.varint());
    const who = name === "" && mail === "" ? "" : `${name} <${mail}>`;
    return { old, new: now, who, time, tz: tz > 0x7fff ? tz - 0x10000 : tz, message: message.replace(/\n$/, "") };
  }
}

/** Steps through the records of a section, from one key on. */
export class Records {
  private reader: BlockReader | null = null;
  private at: number;
  constructor(
    readonly table: Table,
    private readonly section: ReadSection,
    private readonly type: BlockType,
    private readonly from: BStr,
    private readonly skip: SkipValue,
  ) {
    this.at = table.first(section, from);
  }

  get key(): BStr {
    return this.reader!.key;
  }
  get kind(): number {
    return this.reader!.kind;
  }
  get value(): Cursor {
    return this.reader!.value;
  }
  get rawValue(): Uint8Array {
    return this.reader!.rawValue;
  }
  next(): boolean {
    while (!this.reader?.next()) {
      if (this.at >= this.section.end) return false;
      const { block, next } = this.table.block(this.at, this.type);
      this.reader = block.read(this.from, this.skip);
      this.at = next;
    }
    return true;
  }
}

/** The entry that says that there is a log, though an empty one. */
export const emptyLog = (algo: HashAlgo): ReflogEntry => ({ old: algo.nullOid, new: algo.nullOid, who: "", time: 0, tz: 0, message: "" });
export const isMarker = (e: ReflogEntry): boolean => isNullOid(e.old) && isNullOid(e.new);
