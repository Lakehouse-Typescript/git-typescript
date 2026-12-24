import type { Context } from "../context.js";
import { Fsck, FsckOptions } from "../objects/fsck.js";
import { applyDelta, DeltaError } from "../objects/delta.js";
import { type HashAlgo, type ObjectType, type Oid } from "../objects/hash.js";
import { OBJ_BLOB, OBJ_OFS_DELTA, OBJ_REF_DELTA, packTypeName, TYPE_CODES } from "../objects/pack.js";
import type { Repository } from "../repository.js";
import { eachTreeEntry } from "../objects/tree.js";
import { bin, bytesEqual, fromHex, putU32, u32, unbin, type BStr } from "../util/bytes.js";
import { fatal, GitError } from "../util/errors.js";
import { humanBytes } from "../util/human.js";
import { createTemp, DEFAULT_INDEX, encodeIndex, encodeReverse, installFile, reverseOrder, sortRows, sumFile, type IndexRow, type IndexStyle, type Place } from "./index-file.js";
import { adoptReferenced } from "./adopt.js";
import { LinkCheck } from "./links.js";
import { entryHeader } from "./entry.js";
import { PackStream, PackStreamError, type PackProblem, type StreamEntry } from "./stream.js";
import { PackUnpacker } from "./unpack.js";

export interface IndexOptions {
  /** Complete a thin pack from objects already here. */
  fixThin?: boolean;
  /** Keep-file text; "" for an empty one. */
  keep?: BStr | null;
  promisor?: BStr | null;
  /** Object directory to store into; default the repository's own. */
  objectDir?: BStr;
  /** Check the contents of objects as fsck would. */
  fsck?: FsckOptions | null;
  /** Check that everything the objects point at is in the pack or already here. */
  links?: boolean;
  /** Refuse packs with more bytes than this. */
  maxSize?: number;
  bigFileThreshold?: number;
  /** The pack header, when somebody else has read it already. */
  header?: { version: number; count: number };
  index?: IndexStyle;
  /** Write the .rev file; default from pack.writeReverseIndex. */
  reverse?: boolean;
  level?: number;
  /** `bytes` is 0 until a rate can be told. */
  onProgress?: (stage: "Receiving" | "Resolving", done: number, total: number, bytes: number) => void;
}

export interface ReceivePackOptions extends IndexOptions {
  /** Checks both contents (with the default severities unless `fsck` is given) and links. */
  strict?: boolean;
  /** Below this many objects, store them loose. */
  unpackLimit?: number;
}

/** Inflated entries are kept up to this many bytes; the rest is read back when a delta needs it. */
const HEADER_SIZE = 12;
const KEEP_BYTES = 192 << 20;

export interface Entry {
  oid: Oid;
  offset: number;
  end: number;
  crc: number;
  /** Type code as stored. */
  code: number;
  /** Type code of the object, 0 while it is unknown. */
  real: number;
  size: number;
  data: Uint8Array | null;
  /** First delta whose base is this entry by offset, and the next one with the same base. */
  child: Entry | null;
  sibling: Entry | null;
  /** What a resolved delta was applied to. */
  base: Entry | null;
}

/** Wording of index-pack for a broken pack. */
function wording(p: PackProblem, offset: number): { note?: string; text: string } {
  const at = (m: string): string => `pack has bad object at offset ${offset}: ${m}`;
  switch (p.kind) {
    case "eof": return { text: "early EOF" };
    case "signature": return { text: "pack signature mismatch" };
    case "version": return { text: `pack version ${p.version} unsupported` };
    case "type": return { text: at(`unknown object type ${p.code}`) };
    case "inflate": return { note: p.detail && `inflate: data stream error (${p.detail})`, text: at(`inflate returned ${p.code}`) };
    case "overflow": return { text: at("offset value overflow for delta base object") };
    case "bound": return { text: at("delta base offset is out of bound") };
    case "size": return { text: "object size too large for this platform" };
    case "checksum": return { text: "pack is corrupted (SHA1 mismatch)" };
  }
}

const WRITE_CHUNK = 1 << 16;

/** Indexes a pack that arrives as a stream or lies in a file, resolving its deltas. */
export class PackIndexer {
  readonly stream: PackStream;
  /** Objects taken from here to complete a thin pack. */
  completed = 0;
  /** Objects needed that are not in the pack. */
  foreign = 0;
  rows: IndexRow[] = [];
  entries: Entry[] = [];
  packChecksum: Oid = "";
  readonly fsck: Fsck | null;

  private readonly byOffset = new Map<number, Entry>();
  private readonly wantOid = new Map<Oid, Entry[]>();
  private readonly links: LinkCheck | null;
  /** What the objects of a promisor pack refer to. */
  private readonly referenced: Set<Oid> | null;
  private readonly ctx: Context;
  private fd: number;
  private path: BStr | null = null;
  private pending: Uint8Array[] = [];
  private pendingBytes = 0;
  private written = 0;
  private kept = 0;
  private deltas = 0;
  private resolved = 0;
  private readonly checkLocal: boolean;
  private readonly made = new Set<Oid>();

  constructor(
    readonly place: Place,
    readonly algo: HashAlgo,
    readonly options: IndexOptions,
    /** Index this open file in place instead of storing what is pushed. */
    private readonly file: number | null = null,
  ) {
    const { ctx, repo } = place;
    this.ctx = ctx;
    this.fd = file ?? -1;
    this.fsck = options.fsck
      ? new Fsck(
          algo,
          options.fsck,
          (p) => {
            if (p.severity === "warn") ctx.warning(`object ${p.oid}: ${p.message}`);
            else ctx.error(`object ${p.oid}: ${p.message}`);
            return p.severity === "error";
          },
          (m) => ctx.error(m),
        )
      : null;
    this.links = options.links ? new LinkCheck(ctx, algo, repo?.grafts) : null;
    this.referenced = place.repo && options.promisor !== null && options.promisor !== undefined ? new Set() : null;
    this.checkLocal = repo !== null && holdsObjects(repo);
    const big = options.bigFileThreshold ?? 512 << 20;
    this.stream = new PackStream(ctx.platform, algo, {
      onHeader: (n) => {
        if (n > 0) options.onProgress?.("Receiving", 0, n, 0);
      },
      onEntry: (e) => this.entry(e),
      onBytes: (b) => this.store(b),
      onLarge: (code, size) => (code === OBJ_BLOB && size > big ? this.hashLarge(size) : null),
    });
    if (options.header) this.guard(() => this.stream.header(options.header!));
  }

  // ---- receiving

  push(chunk: Uint8Array): void {
    // Nothing worth measuring when all of it comes at once.
    if (this.stream.count > 0) this.inPieces = true;
    this.guard(() => this.stream.push(chunk));
  }
  private inPieces = false;

  private guard<T>(f: () => T): T {
    try {
      return f();
    } catch (e) {
      if (!(e instanceof PackStreamError)) throw e;
      const { note, text } = wording(e.problem, e.offset);
      if (note) this.ctx.error(note);
      throw fatal(text);
    }
  }

  private store(b: Uint8Array): void {
    const { maxSize } = this.options;
    if (maxSize && this.stream.bytes > maxSize) throw fatal(`pack exceeds maximum allowed size (${humanBytes(maxSize < 0 ? maxSize >>> 0 : maxSize)})`);
    if (this.file !== null) return;
    // The buffer behind `b` may be reused by its owner, so small parts are copied together.
    this.pending.push(b.slice());
    this.pendingBytes += b.length;
    if (this.pendingBytes >= WRITE_CHUNK) this.flush();
  }

  private flush(): void {
    if (this.pendingBytes === 0) return;
    if (this.fd < 0) {
      const t = createTemp(this.place, this.packDir(), "tmp_pack_", 0o600);
      this.fd = t.fd;
      this.path = t.path;
    }
    const all = new Uint8Array(this.pendingBytes);
    let at = 0;
    for (const p of this.pending) {
      all.set(p, at);
      at += p.length;
    }
    this.ctx.fs.write(this.fd, all, 0, all.length, this.written);
    this.written += all.length;
    this.pending = [];
    this.pendingBytes = 0;
  }

  private packDir(): BStr {
    return `${this.options.objectDir ?? this.place.repo!.odb.dir}/pack`;
  }

  private readBack(at: number, length: number): Uint8Array {
    this.flush();
    const out = new Uint8Array(length);
    let got = 0;
    while (got < length) {
      const n = this.ctx.fs.read(this.fd, out, got, length - got, at + got);
      if (n === 0) throw fatal("premature end of pack file, some bytes missing");
      got += n;
    }
    return out;
  }

  private largeOid: (() => Oid) | null = null;
  private hashLarge(size: number): (part: Uint8Array) => void {
    const h = this.ctx.platform.createHash(this.algo.name).update(unbin(`blob ${size}\0`));
    this.largeOid = () => h.digest();
    return (part) => void h.update(part);
  }

  private entry(e: StreamEntry): void {
    const delta = e.code === OBJ_OFS_DELTA || e.code === OBJ_REF_DELTA;
    const rec: Entry = { oid: "", offset: e.offset, end: e.end, crc: e.crc, code: e.code, real: delta ? 0 : e.code, size: e.size, data: null, child: null, sibling: null, base: null };
    this.entries.push(rec);
    this.byOffset.set(e.offset, rec);
    if (delta) {
      this.deltas++;
      this.keep(rec, e.data!);
      if (e.baseOid) {
        const l = this.wantOid.get(e.baseOid);
        if (l) l.push(rec);
        else this.wantOid.set(e.baseOid, [rec]);
      } else {
        const base = this.byOffset.get(e.baseOffset);
        if (base) {
          rec.sibling = base.child;
          base.child = rec;
        }
      }
    } else {
      const type = packTypeName(e.code);
      if (e.data) {
        this.identify(rec, type, e.data);
        this.keep(rec, e.data);
      } else {
        rec.oid = this.largeOid!();
        this.made.add(rec.oid);
        if (this.checkLocal && this.place.repo!.odb.has(rec.oid, true)) this.collision(rec.oid, type, this.dataOf(rec));
        this.links?.parse(type, rec.oid, new Uint8Array(0));
      }
    }
    this.options.onProgress?.("Receiving", this.stream.seen, this.stream.count, this.inPieces ? this.stream.bytes + this.algo.rawsz : 0);
  }

  private keep(rec: Entry, data: Uint8Array): void {
    if (this.kept + data.length > KEEP_BYTES) return;
    this.kept += data.length;
    rec.data = data;
  }

  private dataOf(rec: Entry): Uint8Array {
    if (rec.data) return rec.data;
    const raw = this.readBack(rec.offset, rec.end - rec.offset);
    let p = 0;
    while (raw[p++]! & 0x80);
    if (rec.code === OBJ_OFS_DELTA) while (raw[p++]! & 0x80);
    else if (rec.code === OBJ_REF_DELTA) p += this.algo.rawsz;
    return this.ctx.platform.zlib.inflate(raw.subarray(p), rec.size).data;
  }

  /** Name an object and check it. */
  private identify(rec: Entry, type: ObjectType, data: Uint8Array): void {
    const oid = this.ctx.platform.hash(this.algo.name, unbin(`${type} ${data.length}\0`), data);
    rec.oid = oid;
    this.made.add(oid);
    if (this.checkLocal && this.place.repo!.odb.has(oid, true)) this.collision(oid, type, data);
    const links = this.links?.parse(type, oid, data);
    if (this.fsck?.object(type, data, oid)) throw fatal("fsck error in packed object");
    if (links) this.links!.follow(type, oid, data, links);
    if (this.referenced && type !== "blob") {
      const { referenced } = this;
      if (type === "tree") eachTreeEntry(data, this.algo, (kind, child) => void (kind !== "commit" && referenced.add(child)));
      else for (const m of bin(data, 0, headerEnd(data)).matchAll(/^(?:tree|parent|object) ([0-9a-f]+)$/gm)) referenced.add(m[1]!);
    }
  }

  private collision(oid: Oid, type: ObjectType, data: Uint8Array): void {
    const have = this.place.repo!.odb.tryRead(oid, false);
    if (!have) throw fatal(`cannot read existing object ${oid}`);
    if (have.type !== type || !bytesEqual(have.data, data)) throw fatal(`SHA1 COLLISION FOUND WITH ${oid} !`);
  }

  // ---- deltas

  /** Everything that hangs off an object, depth first, so that only one chain is in memory. */
  private resolveFrom(root: Entry, data: Uint8Array | null): void {
    const first = this.childrenOf(root);
    if (first.length === 0) return;
    const stack: { from: Entry; data: Uint8Array; type: ObjectType; todo: Entry[] }[] = [{ from: root, data: data ?? this.dataOf(root), type: packTypeName(root.real), todo: first }];
    while (stack.length > 0) {
      const top = stack[stack.length - 1]!;
      const d = top.todo.pop();
      if (!d) {
        stack.pop();
        continue;
      }
      let out: Uint8Array;
      try {
        out = applyDelta(top.data, this.dataOf(d));
      } catch (e) {
        if (!(e instanceof DeltaError)) throw e;
        if (e.message) this.ctx.error(e.message);
        throw fatal(`pack has bad object at offset ${d.offset}: failed to apply delta`);
      }
      d.data = null;
      d.base = top.from;
      d.real = TYPE_CODES[top.type];
      this.identify(d, top.type, out);
      this.resolved++;
      this.options.onProgress?.("Resolving", this.resolved, this.deltas, 0);
      const more = this.childrenOf(d);
      if (more.length > 0) stack.push({ from: d, data: out, type: top.type, todo: more });
    }
  }

  private childrenOf(rec: Entry): Entry[] {
    const out: Entry[] = [];
    for (let c = rec.child; c; c = c.sibling) out.push(c);
    rec.child = null;
    const named = this.wantOid.get(rec.oid);
    if (named) {
      out.push(...named);
      this.wantOid.delete(rec.oid);
    }
    return out;
  }

  private resolve(): void {
    if (this.deltas === 0) return;
    this.options.onProgress?.("Resolving", 0, this.deltas, 0);
    for (let i = 0; i < this.stream.count; i++) {
      const e = this.entries[i]!;
      if (e.code !== OBJ_OFS_DELTA && e.code !== OBJ_REF_DELTA) {
        this.resolveFrom(e, null);
        e.data = null;
      }
    }
  }

  private unresolved(): number {
    return this.deltas - this.resolved;
  }

  /** Append the bases a thin pack leaves out. */
  private completeThin(): void {
    const { odb } = this.place.repo!;
    const waiting = [...this.wantOid.entries()].map(([oid, list]) => ({ oid, first: list[0]!.offset })).sort((a, b) => a.first - b.first);
    // What follows the last object is the old checksum.
    this.flush();
    let at = this.stream.bytes - this.algo.rawsz;
    const { zlib } = this.ctx.platform;
    const { fs } = this.ctx;
    for (const { oid } of waiting) {
      if (!this.wantOid.has(oid) || this.made.has(oid)) continue;
      const o = odb.tryRead(oid, false);
      if (!o) continue;
      const head = entryHeader(TYPE_CODES[o.type], o.data.length);
      const body = zlib.deflate(o.data, this.options.level ?? -1);
      fs.write(this.fd, head, 0, head.length, at);
      fs.write(this.fd, body, 0, body.length, at + head.length);
      const end = at + head.length + body.length;
      const code = TYPE_CODES[o.type];
      const rec: Entry = { oid, offset: at, end, crc: zlib.crc32(body, zlib.crc32(head)), code, real: code, size: o.data.length, data: null, child: null, sibling: null, base: null };
      this.entries.push(rec);
      this.made.add(oid);
      this.completed++;
      at = end;
      this.resolveFrom(rec, o.data);
    }
    if (this.completed > 0) this.packChecksum = this.rehash(at);
  }

  /** The object count changed, and with it the checksum of the whole file. */
  private rehash(size: number): Oid {
    const { fs } = this.ctx;
    const count = new Uint8Array(4);
    putU32(count, 0, this.entries.length);
    fs.write(this.fd, count, 0, 4, 8);
    const sum = sumFile(this.ctx, this.fd, size, this.algo);
    const raw = fromHex(sum);
    fs.write(this.fd, raw, 0, raw.length, size);
    fs.ftruncate(this.fd, size + raw.length);
    return sum;
  }

  // ---- the end

  /** Resolve deltas and check everything; nothing is in place yet. */
  complete(): void {
    this.guard(() => this.stream.end());
    this.packChecksum = this.stream.checksum;
    this.resolve();
    if (this.unresolved() > 0 && this.options.fixThin && this.place.repo) this.completeThin();
    const left = this.unresolved();
    if (left > 0) throw fatal(`pack has ${left} unresolved delta${left === 1 ? "" : "s"}`);
    if (this.links) this.checkLinks();
    this.rows = sortRows(this.entries.map((e) => ({ oid: e.oid, offset: e.offset, crc: e.crc })));
    if (this.links) {
      for (let i = 1; i < this.rows.length; i++) {
        if (this.rows[i]!.oid === this.rows[i - 1]!.oid) throw fatal(`The same object ${this.rows[i]!.oid} appears twice in the pack`);
      }
    }
  }

  private checkLinks(): void {
    const odb = this.place.repo?.odb;
    for (const l of this.links!.wanted()) {
      if (this.made.has(l.oid)) continue;
      const have = odb?.tryInfo(l.oid, false);
      if (!have) throw fatal(`did not receive expected object ${l.oid}`);
      if (have.type !== l.type) throw fatal(`object ${l.oid}: expected type ${l.type}, found ${have.type}`);
      this.foreign++;
    }
  }

  encodeIndex(): Uint8Array {
    return encodeIndex(this.ctx.platform, this.algo, this.rows, this.packChecksum, this.options.index ?? DEFAULT_INDEX);
  }
  encodeReverse(): Uint8Array {
    return encodeReverse(this.ctx.platform, this.algo, reverseOrder(this.rows), this.packChecksum);
  }

  get wantsReverse(): boolean {
    return this.options.reverse ?? this.place.repo?.config.bool("pack.writereverseindex", true) ?? true;
  }

  /** Move the files into place. `base` is their path without the ending; default in the object directory. */
  install(base: BStr = `${this.packDir()}/pack-${this.packChecksum}`, names: { pack?: BStr; index?: BStr } = {}): { base: BStr; kept: boolean } {
    const { ctx } = this;
    const { fs } = ctx;
    if (this.file === null) {
      this.flush();
      if (this.place.repo?.fsyncs("pack")) this.ctx.sync(this.fd);
    }
    const pack = names.pack ?? base + ".pack";
    const index = names.index ?? base + ".idx";
    const side = (ext: string): BStr => pack.slice(0, -5) + "." + ext;
    let kept = false;
    if (this.file === null) {
      fs.chmod(this.path!, 0o444);
      this.place.repo?.adjustShared(this.path!, false);
      if (fs.lstat(pack)) fs.unlink(this.path!);
      else fs.rename(this.path!, pack);
      this.path = null;
    }
    const note = (ext: string, text: BStr): boolean => {
      try {
        fs.writeFile(side(ext), unbin(text === "" ? "" : text + "\n"), { flag: "wx", mode: 0o600 });
        return true;
      } catch (e) {
        if ((e as { code?: string }).code === "EEXIST") return false;
        throw fatal(`cannot write ${ext} file '${side(ext)}': ${(e as Error).message}`);
      }
    };
    if (this.options.keep !== null && this.options.keep !== undefined) kept = note("keep", this.options.keep);
    if (this.options.promisor !== null && this.options.promisor !== undefined) note("promisor", this.options.promisor);
    if (this.wantsReverse) installFile(this.place, names.index ? names.index.slice(0, -4) + ".rev" : side("rev"), this.encodeReverse(), "tmp_rev_");
    installFile(this.place, index, this.encodeIndex(), "tmp_idx_");
    this.place.repo?.odb.refresh();
    if (this.referenced) {
      for (const oid of this.made) this.referenced.delete(oid);
      adoptReferenced(this.place.repo!, this.referenced);
    }
    return { base, kept };
  }

  /** .gitmodules files that trees in this pack name but that nobody has seen. */
  missingModules(): Oid[] {
    const odb = this.place.repo?.odb;
    const out = this.fsck?.pendingModules().filter((oid) => !this.made.has(oid) && !odb?.has(oid)) ?? [];
    this.fsck?.forget(out);
    return out;
  }

  /** Checks that need the finished pack: files git itself reads that trees name. Returns whether all is well. */
  lateChecks(): boolean {
    if (!this.fsck) {
      this.close();
      return true;
    }
    const odb = this.place.repo?.odb;
    const here = new Map(this.entries.map((e) => [e.oid, e]));
    const bad = this.fsck.finish((oid) => {
      const e = here.get(oid);
      return e ? { type: packTypeName(e.real), data: this.rebuild(e) } : (odb?.tryRead(oid, false) ?? null);
    });
    this.close();
    return !bad;
  }

  /** The object an entry stands for, from the file. */
  private rebuild(e: Entry): Uint8Array {
    const chain: Entry[] = [];
    let cur = e;
    for (; cur.base; cur = cur.base) chain.push(cur);
    let data = this.dataOf(cur);
    while (chain.length > 0) data = applyDelta(data, this.dataOf(chain.pop()!));
    return data;
  }

  close(): void {
    if (this.fd >= 0) this.ctx.fs.close(this.fd);
    this.fd = -1;
  }
  /** Drop what was stored so far. */
  abort(): void {
    this.close();
    if (this.path !== null) this.ctx.fs.unlink(this.path);
    this.path = null;
  }
}

/** Whether there is anything to compare incoming objects with. */
/** Where the empty line after the header of a commit or tag is. */
function headerEnd(data: Uint8Array): number {
  for (let i = data.indexOf(10); i >= 0; i = data.indexOf(10, i + 1)) if (data[i + 1] === 10) return i;
  return data.length;
}

function holdsObjects(repo: Repository): boolean {
  const { odb, ctx } = repo;
  if (odb.packs().length > 0) return true;
  for (const d of odb.directories()) {
    try {
      if (ctx.fs.readdir(d).some((e) => /^[0-9a-f]{2}$/.test(e.name))) return true;
    } catch {
      // Not there yet.
    }
  }
  return false;
}

export interface ReceivedPack {
  /** Checksum of the pack, null when its objects were stored loose. */
  pack: Oid | null;
  /** Path of the installed files without their endings. */
  base: BStr | null;
  /** A .keep file was made for this pack, and is to be removed once its objects are in use. */
  kept: boolean;
  objects: number;
  /** The pack needed nothing from outside. */
  connected: boolean;
  /** .gitmodules files that trees in the pack name and that nobody has seen. */
  modules: Oid[];
}

/**
 * Takes in the pack a fetch or push brings: small ones become loose objects,
 * larger ones are stored and indexed.
 */
export class PackReceiver {
  private indexer: PackIndexer | null = null;
  private unpacker: PackUnpacker | null = null;
  private head: Uint8Array | null = new Uint8Array(0);

  constructor(
    readonly repo: Repository,
    readonly options: ReceivePackOptions = {},
  ) {
    if (options.strict) this.options = { ...options, links: true, fsck: options.fsck ?? new FsckOptions() };
  }

  /** The whole pack has arrived. */
  get done(): boolean {
    return (this.indexer?.stream ?? this.unpacker?.stream)?.done ?? false;
  }
  /** Bytes after the end of the pack. */
  get rest(): Uint8Array {
    return (this.indexer?.stream ?? this.unpacker?.stream)?.rest ?? new Uint8Array(0);
  }

  /** Objects added from our own to a thin pack. */
  get completed(): number {
    return this.indexer?.completed ?? 0;
  }

  push(chunk: Uint8Array): void {
    if (this.head) {
      const all = new Uint8Array(this.head.length + chunk.length);
      all.set(this.head);
      all.set(chunk, this.head.length);
      this.head = all;
      if (all.length < HEADER_SIZE) return;
      this.start(u32(all, 8));
      chunk = all;
      this.head = null;
    }
    (this.indexer ?? this.unpacker)!.push(chunk);
  }

  private start(count: number): void {
    const { repo, options } = this;
    if (options.unpackLimit !== undefined && count < options.unpackLimit) {
      this.unpacker = new PackUnpacker(repo, options);
    } else {
      this.indexer = new PackIndexer({ ctx: repo.ctx, repo }, repo.algo, { bigFileThreshold: repo.config.int("core.bigfilethreshold", 512 << 20), ...options });
    }
  }

  finish(): ReceivedPack {
    if (this.head) throw fatal("early EOF");
    if (this.unpacker) {
      try {
        this.unpacker.finish();
      } finally {
        this.unpacker.close();
      }
      return { pack: null, base: null, kept: false, objects: this.unpacker.stream.count, connected: false, modules: [] };
    }
    const x = this.indexer!;
    let at: { base: BStr; kept: boolean };
    try {
      x.complete();
      if (x.stream.count === 0) {
        x.abort();
        return { pack: null, base: null, kept: false, objects: 0, connected: true, modules: [] };
      }
      at = x.install();
    } catch (e) {
      x.abort();
      throw e;
    }
    const modules = this.options.links ? [] : x.missingModules();
    if (!x.lateChecks()) throw new GitError("FATAL", "fsck error in pack objects");
    return { pack: x.packChecksum, ...at, objects: x.stream.count, connected: this.options.links === true && x.foreign === 0, modules };
  }

  abort(): void {
    this.indexer?.abort();
    this.unpacker?.close();
  }
}
