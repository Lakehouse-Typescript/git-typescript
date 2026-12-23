import type { ObjectType, Oid } from "../objects/hash.js";
import { OBJ_OFS_DELTA, OBJ_REF_DELTA, packTypeName, TYPE_CODES, type Pack } from "../objects/pack.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { GitError } from "../util/errors.js";
import { nameHash } from "./name-hash.js";
import { searchDeltas } from "./delta-search.js";

/** One object of a pack in the making. */
export class PackItem {
  /** Pack type code; 0 until `PackPlan.examine`. */
  type = 0;
  /** Bytes of the whole object. */
  size = 0;
  /** A copy the repository has in a pack already. */
  pack: Pack | null = null;
  offset = 0;
  /** What this one is stored as a difference to. */
  base: PackItem | null = null;
  /** The delta is the one found in `pack`. */
  reused = false;
  delta: Uint8Array | null = null;
  deltaSize = 0;
  /** Steps to a whole object. */
  depth = 0;
  /** Longest chain of reused deltas built on this one. */
  height = 0;
  noDelta = false;
  /** Where it was written, -1 before. */
  at = -1;
  /** Which of several output files holds it. */
  file = 0;
  crc = 0;
  constructor(
    readonly oid: Oid,
    readonly hash: number,
    /** Not packed: the receiver has it, so it may serve as a base. */
    readonly outside: boolean,
  ) {}
}

export interface PlanOptions {
  window?: number;
  /** Bytes the search window may take, 0 for no limit. */
  windowMemory?: number;
  depth?: number;
  /** Take over deltas found in packs. */
  reuseDelta?: boolean;
  /** Take over compressed data found in packs. */
  reuseObject?: boolean;
  /** Objects from this size on are stored whole. */
  bigFile?: number;
  hash?: (path: BStr) => number;
  /** Asked before an object may be stored as a difference to another. */
  allowBase?: (item: PackItem, base: PackItem) => boolean;
  onProgress?: (done: number, total: number) => void;
  onError?: (message: string) => void;
}

export const DEFAULT_WINDOW = 10;
export const DEFAULT_DEPTH = 50;
/** Smaller objects do not pay for a delta. */
const MIN_DELTA_TARGET = 50;

/** Decides which objects go into a pack and how each of them is stored. */
export class PackPlan {
  readonly items: PackItem[] = [];
  readonly byOid = new Map<Oid, PackItem>();
  /** Objects known to the receiver, only used as bases. */
  readonly outside: PackItem[] = [];
  /** Objects that went through the search for deltas. */
  searched = 0;

  constructor(
    readonly repo: Repository,
    readonly o: PlanOptions = {},
  ) {}

  add(oid: Oid, type: ObjectType | null, path: BStr = "", hash = (this.o.hash ?? nameHash)(path)): PackItem | null {
    return this.put(oid, type, hash, false);
  }

  addOutside(oid: Oid, type: ObjectType | null, path: BStr): void {
    this.put(oid, type, (this.o.hash ?? nameHash)(path), true);
  }

  private put(oid: Oid, type: ObjectType | null, hash: number, outside: boolean): PackItem | null {
    if (this.byOid.has(oid)) return null;
    const it = new PackItem(oid, hash, outside);
    if (type) it.type = TYPE_CODES[type];
    this.byOid.set(oid, it);
    (outside ? this.outside : this.items).push(it);
    return it;
  }

  /** Find out sizes and which stored deltas can be used again. */
  examine(): void {
    const { reuseDelta = true, reuseObject = true } = this.o;
    const packed: PackItem[] = [];
    for (const it of this.items) this.locate(it, packed);
    for (const it of this.outside) this.locate(it, packed);
    // In pack order the entry headers are read front to back.
    packed.sort((a, b) => (a.pack === b.pack ? a.offset - b.offset : a.pack!.name < b.pack!.name ? -1 : 1));
    const at = new Map<Pack, Map<number, PackItem>>();
    for (const it of packed) {
      let m = at.get(it.pack!);
      if (!m) at.set(it.pack!, (m = new Map()));
      m.set(it.offset, it);
    }
    for (const it of packed) {
      const pack = it.pack!;
      try {
        const e = pack.entry(it.offset);
        if (e.code !== OBJ_OFS_DELTA && e.code !== OBJ_REF_DELTA) {
          it.type = TYPE_CODES[packTypeName(e.code)];
          it.size = e.size;
          continue;
        }
        if (reuseDelta && reuseObject && !it.outside) {
          let base = e.baseOffset === undefined ? this.byOid.get(e.baseOid!) : at.get(pack)!.get(e.baseOffset);
          if (!base && e.baseOffset !== undefined) {
            const i = pack.orderOf(e.baseOffset);
            if (i >= 0) base = this.byOid.get(pack.index.oidAt(pack.order().positions[i]!));
          }
          if (base && base !== it && (this.o.allowBase?.(it, base) ?? true)) {
            it.base = base;
            it.reused = true;
            it.deltaSize = e.size;
            continue;
          }
        }
        this.measure(it);
      } catch (e) {
        if (!(e instanceof GitError)) throw e;
        this.measure(it);
      }
    }
    this.untangle();
    for (const it of this.items) if (it.type === 0) it.type = this.typeOf(it);
  }

  private locate(it: PackItem, packed: PackItem[]): void {
    if (!it.pack) {
      const p = this.repo.odb.findPacked(it.oid);
      if (!p) {
        this.measure(it);
        return;
      }
      it.pack = p.pack;
      it.offset = p.offset;
    }
    packed.push(it);
  }

  private measure(it: PackItem): void {
    const i = this.repo.odb.tryInfo(it.oid, false);
    if (!i) {
      if (it.outside) return;
      throw new GitError("OBJECT_NOT_FOUND", `unable to get type of object ${it.oid}`);
    }
    it.type = TYPE_CODES[i.type];
    it.size = i.size;
    it.pack = i.pack ?? null;
    it.offset = i.offset ?? 0;
  }

  private typeOf(it: PackItem): number {
    const chain: PackItem[] = [];
    let cur = it;
    while (cur.type === 0 && cur.base) {
      chain.push(cur);
      cur = cur.base;
    }
    for (const c of chain) c.type = cur.type;
    return cur.type;
  }

  /** Give up reused deltas that go round in circles (over several packs) or are too deep. */
  private untangle(): void {
    const max = this.o.depth ?? DEFAULT_DEPTH;
    const settled = new Set<PackItem>();
    const chain: PackItem[] = [];
    const open = new Set<PackItem>();
    for (const it of this.items) {
      if (!it.base || settled.has(it)) continue;
      let cur: PackItem = it;
      while (cur.base && !settled.has(cur)) {
        if (open.has(cur)) {
          this.drop(cur);
          break;
        }
        open.add(cur);
        chain.push(cur);
        cur = cur.base;
      }
      while (chain.length) {
        const c = chain.pop()!;
        open.delete(c);
        settled.add(c);
        if (!c.base) continue;
        if (c.base.depth + 1 > max) this.drop(c);
        else c.depth = c.base.depth + 1;
      }
    }
    // Deepest first, so that every base learns how much hangs on it.
    const reused = this.items.filter((i) => i.base).sort((a, b) => b.depth - a.depth);
    for (const it of reused) it.base!.height = Math.max(it.base!.height, it.height + 1);
  }

  private drop(it: PackItem): void {
    it.base = null;
    it.reused = false;
    it.depth = 0;
    this.measure(it);
  }

  /** Look for new deltas among the objects that have none yet. */
  compress(): void {
    const { window = DEFAULT_WINDOW, depth = DEFAULT_DEPTH, bigFile = 512 << 20 } = this.o;
    if (window < 1 || depth < 1) return;
    const list = this.items.filter((i) => !i.base && !i.noDelta && i.size >= MIN_DELTA_TARGET && i.size < bigFile);
    this.searched = list.length;
    if (list.length === 0) return;
    const bases = this.outside.filter((i) => i.type !== 0 && i.size >= MIN_DELTA_TARGET && i.size < bigFile);
    searchDeltas(this.repo.odb, list, bases, { ...this.o, window, depth });
  }
}
