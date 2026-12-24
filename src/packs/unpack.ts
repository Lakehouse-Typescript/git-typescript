import { parseInteger } from "../config/config.js";
import type { Context } from "../context.js";
import { applyDelta, DeltaError } from "../objects/delta.js";
import { Fsck, FsckOptions } from "../objects/fsck.js";
import type { ObjectType, Oid, RawObject } from "../objects/hash.js";
import { ObjectDatabase } from "../objects/odb.js";
import { OBJ_OFS_DELTA, OBJ_REF_DELTA, packTypeName } from "../objects/pack.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { ExitError, fatal } from "../util/errors.js";
import { LinkCheck, type Link } from "./links.js";
import { PackStream, PackStreamError, type StreamEntry } from "./stream.js";

export interface UnpackOptions {
  dryRun?: boolean;
  /** Go on after broken objects as well as possible. */
  recover?: boolean;
  fsck?: FsckOptions | null;
  links?: boolean;
  maxSize?: number;
  /** The pack header, when somebody else has read it already. */
  header?: { version: number; count: number };
  /** Object directory to store into; default the repository's own. */
  objectDir?: BStr;
  onProgress?: (stage: "Receiving" | "Resolving", done: number, total: number, bytes: number) => void;
}

/** The object database to store into: the repository's, or one in `dir` that can see the repository's. */
function storeAt(repo: Repository, dir: BStr | undefined): ObjectDatabase {
  if (dir === undefined || dir === repo.odb.dir) return repo.odb;
  const db = new ObjectDatabase(repo.ctx.platform, dir, repo.algo, repo.odb.options);
  db.extraAlternates = repo.odb.directories();
  return db;
}

interface Waiting {
  offset: number;
  delta: Uint8Array;
}
interface Held extends RawObject {
  oid: Oid;
  links: Link[];
}

/** Stores the objects of a pack one by one as loose objects. */
export class PackUnpacker {
  readonly stream: PackStream;
  /** Something was wrong, but `recover` let it pass. */
  failed = false;
  private readonly ctx: Context;
  private readonly store: ObjectDatabase;
  /** Names of the objects at pack offsets; "" for a delta that waits. */
  private readonly names = new Map<number, Oid>();
  private readonly byOffset = new Map<number, Waiting[]>();
  private readonly byOid = new Map<Oid, Waiting[]>();
  private waiting = 0;
  private readonly recent = new Map<Oid, RawObject>();
  private recentBytes = 0;
  private readonly fsck: Fsck | null;
  private readonly links: LinkCheck | null;
  /** With checks on, nothing but blobs is stored before all of it has passed. */
  private readonly held = new Map<Oid, Held>();
  /** What arrives is kept when every entry has come. */
  private readonly fresh: ReturnType<ObjectDatabase["group"]>;
  private readonly forget: () => void;
  /** The most memory that may be used for one object that is not big. */
  private readonly room: number;
  private readonly big: number;

  constructor(
    readonly repo: Repository,
    private readonly options: UnpackOptions = {},
  ) {
    const { ctx } = repo;
    this.ctx = ctx;
    this.store = storeAt(repo, options.objectDir);
    this.fresh = this.store.group();
    this.forget = ctx.onExit(() => this.close());
    this.room = Number(parseInteger(ctx.env["GIT_ALLOC_LIMIT"] || "0")) || Infinity;
    this.big = repo.config.int("core.bigfilethreshold", 512 << 20);
    this.fsck = options.fsck
      ? new Fsck(
          repo.algo,
          options.fsck,
          (p) => {
            if (p.severity === "warn") ctx.warning(`object ${p.oid}: ${p.message}`);
            else ctx.error(`object ${p.oid}: ${p.message}`);
            return p.severity === "error";
          },
          (m) => ctx.error(m),
        )
      : null;
    this.links = options.links ? new LinkCheck(ctx, repo.algo, repo.grafts) : null;
    this.stream = new PackStream(ctx.platform, repo.algo, {
      onHeader: (n) => options.onProgress?.("Receiving", 0, n, 0),
      onBroken: (e) => {
        if (!options.recover) return false;
        this.complain(e);
        return (this.failed = true);
      },
      onEntry: (e) => this.entry(e),
      onBytes: () => {
        if (options.maxSize && this.stream.bytes > options.maxSize) throw fatal("pack exceeds maximum allowed size");
      },
    });
    if (options.header) this.guard(() => this.stream.header(options.header!));
  }

  push(chunk: Uint8Array): void {
    this.guard(() => this.stream.push(chunk));
  }

  private guard(f: () => void): void {
    try {
      f();
    } catch (e) {
      this.explain(e);
    }
  }

  private explain(e: unknown): never {
    if (!(e instanceof PackStreamError)) throw e;
    const p = e.problem;
    switch (p.kind) {
      case "eof": throw fatal("early EOF");
      case "signature": throw fatal("bad pack file");
      case "version": throw fatal(`unknown pack file version ${p.version}`);
      case "overflow": throw fatal("offset value overflow for delta base object");
      case "bound": throw fatal("offset value out of bound for delta base object");
      case "size": throw fatal("object size too large for this platform");
      case "checksum": throw fatal("final sha1 did not match");
    }
    this.complain(e);
    throw new ExitError(1);
  }
  private complain({ problem }: PackStreamError): void {
    if (problem.kind === "type") this.ctx.error(`bad object type ${problem.code}`);
    if (problem.kind === "inflate") {
      if (problem.detail) this.ctx.error(`inflate: data stream error (${problem.detail})`);
      this.ctx.error(`inflate returned ${problem.code}`);
    }
  }

  private entry(e: StreamEntry): void {
    const data = e.data!;
    if (e.code !== OBJ_OFS_DELTA && e.code !== OBJ_REF_DELTA) {
      this.add(packTypeName(e.code), data, e.offset);
    } else if (!this.options.dryRun) {
      const w: Waiting = { offset: e.offset, delta: data };
      const base = e.baseOid ?? this.names.get(e.baseOffset);
      const have = base ? this.find(base) : null;
      if (have) this.apply(have, w);
      else {
        this.waiting++;
        this.names.set(e.offset, "");
        if (e.baseOid) push(this.byOid, e.baseOid, w);
        else push(this.byOffset, e.baseOffset, w);
      }
    }
    this.settle();
    this.options.onProgress?.("Receiving", this.stream.seen, this.stream.count, this.stream.bytes);
  }

  private find(oid: Oid): RawObject | null {
    return this.held.get(oid) ?? this.recent.get(oid) ?? this.store.tryRead(oid, false);
  }

  private apply(base: RawObject, w: Waiting): void {
    let out: Uint8Array;
    try {
      out = applyDelta(base.data, w.delta);
    } catch (e) {
      if (!(e instanceof DeltaError)) throw e;
      if (e.message) this.ctx.error(e.message);
      throw fatal("failed to apply delta");
    }
    this.add(base.type, out, w.offset);
  }

  private add(type: ObjectType, data: Uint8Array, offset: number): void {
    const todo = [{ type, data, offset }];
    for (let o = todo.pop(); o; o = todo.pop()) {
      const oid = this.keep(o.type, o.data);
      this.names.set(o.offset, oid);
      const next = [...(this.byOffset.get(o.offset) ?? []), ...(this.byOid.get(oid) ?? [])];
      this.byOffset.delete(o.offset);
      this.byOid.delete(oid);
      for (const w of next) {
        this.waiting--;
        this.apply(o, w);
      }
    }
  }

  private keep(type: ObjectType, data: Uint8Array): Oid {
    if (this.options.dryRun) return this.store.hash(type, data);
    if (data.length >= this.room && data.length <= this.big) throw fatal(`attempting to allocate ${data.length + 1} over limit ${this.room}`);
    let oid: Oid;
    const checked = this.links !== null || this.fsck !== null;
    if (checked && type !== "blob") {
      oid = this.store.hash(type, data);
      this.held.set(oid, { oid, type, data, links: this.links?.parse(type, oid, data) ?? [] });
    } else {
      oid = this.store.write(type, data);
      this.links?.parse(type, oid, data);
    }
    if (!this.recent.has(oid) && data.length < 16 << 20) {
      this.recent.set(oid, { type, data });
      this.recentBytes += data.length;
      for (const [old, o] of this.recent) {
        if (this.recentBytes < 64 << 20) break;
        this.recent.delete(old);
        this.recentBytes -= o.data.length;
      }
    }
    return oid;
  }

  /** Keep what has come once that is every entry, and check it. A check that fails takes nothing back. */
  private settle(): void {
    if (this.stream.seen !== this.stream.count || this.settled) return;
    this.settled = true;
    this.fresh.finish();
    this.fresh[Symbol.dispose]();
    if (this.waiting > 0) throw fatal("unresolved deltas left after unpacking");
    for (const h of this.held.values()) this.release(h.oid);
    if (this.fsck?.finish((oid) => this.store.tryRead(oid, false))) throw fatal("fsck error in pack objects");
  }
  private settled = false;

  finish(): void {
    this.settle();
    this.guard(() => this.stream.end());
    this.close();
  }

  /** Objects are dropped when some of the entries are missing. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.forget();
    if (!this.settled) this.fresh[Symbol.dispose]();
    if (this.store !== this.repo.odb) this.store.close();
  }
  private closed = false;

  /** Check an object that was held back and store it after everything it points at. */
  private release(oid: Oid): void {
    const stack: { h: Held; links: Link[]; at: number }[] = [];
    const open = (h: Held): void => {
      this.held.delete(h.oid);
      if (this.fsck?.object(h.type, h.data, h.oid)) throw fatal("fsck error in packed object");
      stack.push({ h, links: this.links ? this.links.follow(h.type, h.oid, h.data, h.links) : [], at: 0 });
    };
    open(this.held.get(oid)!);
    while (stack.length > 0) {
      const top = stack[stack.length - 1]!;
      const l = top.links[top.at++];
      if (!l) {
        this.store.write(top.h.type, top.h.data);
        stack.pop();
        continue;
      }
      const next = this.held.get(l.oid);
      if (next) open(next);
      else if (!stack.some((s) => s.h.oid === l.oid) && this.store.tryInfo(l.oid, false)?.type !== l.type) throw fatal("object of unexpected type");
    }
  }
}

function push<K>(m: Map<K, Waiting[]>, k: K, w: Waiting): void {
  const l = m.get(k);
  if (l) l.push(w);
  else m.set(k, [w]);
}
