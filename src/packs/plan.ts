import type { ObjectType, Oid } from "../objects/hash.js";
import type { FullObjectInfo, ObjectInfo } from "../objects/odb.js";
import { OBJ_OFS_DELTA, OBJ_REF_DELTA, packTypeName, TYPE_CODES, type Pack } from "../objects/pack.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { GitError } from "../util/errors.js";
import type { Steps } from "../util/steps.js";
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
  /** Whoever made `pack` compared it with the others there and found nothing. */
  settled = false;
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
  /** Hash of its path; like paths sort together. */
  hash = 0;
  /** Number of the path it was found at, when the plan goes by path. */
  group = 0;
  /** Where it was written, -1 before. */
  at = -1;
  /** Which of several output files holds it. */
  file = 0;
  crc = 0;
  constructor(
    readonly oid: Oid,
    /** Not packed: the receiver has it, so it may serve as a base. */
    public outside: boolean,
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
  /** Files that are to be stored whole. */
  noDelta?: (path: BStr) => boolean;
  /** Compare the versions of each file with each other before looking further. */
  byPath?: boolean;
  onPathProgress?: (done: number, total: number) => void;
  /** What else the receiver will be able to use as the base of a delta that we have already. */
  given?: (oid: Oid) => PackItem | null;
  /** Items with a higher value make better bases. */
  rank?: (item: PackItem) => number;
  onExamine?: (done: number, total: number) => void;
  onProgress?: (done: number, total: number) => void;
  onError?: (message: string) => void;
}

const DEFAULT_WINDOW = 10;
const DEFAULT_DEPTH = 50;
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

  hashOf(path: BStr): number {
    return (this.o.hash ?? nameHash)(path);
  }

  add(oid: Oid, type: ObjectType | null, path: BStr = ""): PackItem | null {
    const it = this.put(oid, type, false);
    if (it) this.name(it, path);
    return it;
  }

  addOutside(oid: Oid, type: ObjectType | null, path: BStr): PackItem | null {
    const it = this.put(oid, type, true);
    if (it) this.name(it, path);
    return it;
  }

  private readonly paths = new Map<BStr, number>();
  /** Record the path an object was found at. */
  name(it: PackItem, path: BStr): void {
    it.hash = this.hashOf(path);
    if (path !== "" && this.o.noDelta?.(path)) it.noDelta = true;
    if (!this.o.byPath) return;
    let n = this.paths.get(path);
    if (n === undefined) this.paths.set(path, (n = this.paths.size));
    it.group = n;
  }

  private put(oid: Oid, type: ObjectType | null, outside: boolean): PackItem | null {
    const had = this.byOid.get(oid);
    if (had) {
      if (!had.outside || outside) return null;
      had.outside = false;
      this.outside.splice(this.outside.indexOf(had), 1);
      this.items.push(had);
      return had;
    }
    const it = new PackItem(oid, outside);
    if (type) it.type = TYPE_CODES[type];
    this.byOid.set(oid, it);
    (outside ? this.outside : this.items).push(it);
    return it;
  }

  /** Find out sizes and which stored deltas can be used again. */
  *examine(): Steps {
    const { reuseDelta = true, reuseObject = true } = this.o;
    const packed: PackItem[] = [];
    this.fetchLacking();
    for (const some of [this.items, this.outside]) {
      for (const it of some) {
        this.locate(it, packed);
        yield;
      }
    }
    // In pack order the entry headers are read front to back.
    packed.sort((a, b) => (a.pack === b.pack ? a.offset - b.offset : a.pack!.name < b.pack!.name ? -1 : 1));
    const at = new Map<Pack, Map<number, PackItem>>();
    for (const it of packed) {
      let m = at.get(it.pack!);
      if (!m) at.set(it.pack!, (m = new Map()));
      m.set(it.offset, it);
    }
    const total = this.items.length + this.outside.length;
    let done = 0;
    for (const some of [this.items, this.outside]) for (const it of some) if (!it.pack) this.o.onExamine?.(++done, total);
    for (const it of packed) {
      const pack = it.pack!;
      this.o.onExamine?.(++done, total);
      yield;
      try {
        const e = pack.entry(it.offset);
        if (e.code !== OBJ_OFS_DELTA && e.code !== OBJ_REF_DELTA) {
          it.type = TYPE_CODES[packTypeName(e.code)];
          it.size = e.size;
          it.settled = reuseDelta && reuseObject;
          continue;
        }
        if (reuseDelta && reuseObject && !it.outside) {
          let base = e.baseOffset === undefined ? this.byOid.get(e.baseOid!) : at.get(pack)!.get(e.baseOffset);
          if (!base) {
            const oid = e.baseOid ?? pack.oidAt(e.baseOffset!);
            if (oid !== null) base = this.byOid.get(oid) ?? this.o.given?.(oid) ?? undefined;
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

  /** In a partial clone, get everything that is not there in one go. */
  private fetchLacking(): void {
    if (this.repo.partial && this.repo.odb.options.fetchMissing) this.repo.prefetch(this.items.filter((i) => !i.pack).map((i) => i.oid));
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
    const { odb } = this.repo;
    let i: Partial<FullObjectInfo> & ObjectInfo | null = odb.tryInfo(it.oid, false);
    if (!i) {
      if (it.outside) return;
      const { type, data } = odb.readAt(it.oid, null, 0);
      i = { type, size: data.length };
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
  *compress(): Steps {
    const { window = DEFAULT_WINDOW, depth = DEFAULT_DEPTH } = this.o;
    if (window < 1 || depth < 1) return;
    if (this.o.byPath) yield* this.compressPaths(window, depth);
    const list = this.items.filter((i) => !i.base && this.fit(i));
    this.searched = list.length;
    if (list.length === 0) return;
    yield* searchDeltas(this.repo.odb, list, this.outside.filter((i) => this.fit(i)), { ...this.o, window, depth });
  }

  private fit(i: PackItem): boolean {
    return !i.noDelta && i.type !== 0 && i.size >= MIN_DELTA_TARGET && i.size < (this.o.bigFile ?? 512 << 20);
  }

  private *compressPaths(window: number, depth: number): Steps {
    const groups = new Map<number, { items: PackItem[]; outside: PackItem[] }>();
    const of = (i: PackItem): { items: PackItem[]; outside: PackItem[] } => {
      const key = i.group * 8 + i.type;
      let g = groups.get(key);
      if (!g) groups.set(key, (g = { items: [], outside: [] }));
      return g;
    };
    for (const i of this.items) of(i).items.push(i);
    for (const i of this.outside) of(i).outside.push(i);
    let done = 0;
    const total = this.items.length + this.outside.length;
    for (const g of groups.values()) {
      const list = g.items.filter((i) => !i.base && this.fit(i));
      const bases = g.outside.filter((i) => this.fit(i));
      if (list.length > 0 && list.length + bases.length > 1) yield* searchDeltas(this.repo.odb, list, bases, { ...this.o, window, depth, onProgress: undefined });
      this.o.onPathProgress?.((done += g.items.length + g.outside.length), total);
    }
  }
}
