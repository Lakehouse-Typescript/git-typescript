import { parseBool, type Config } from "../config/config.js";
import type { Repository } from "../repository.js";
import { encodeTree, MODE_TREE, modeStr, modeType, type TreeEntry } from "../objects/tree.js";
import type { Oid } from "../objects/hash.js";
import { S_IFGITLINK, S_IFMT, type Stat } from "../platform/types.js";
import { bin, ByteWriter, toHex, u16, u32, type BStr } from "../util/bytes.js";
import { fatal, GitError } from "../util/errors.js";
import { readOrNull } from "../util/fsutil.js";
import { LockFile } from "../util/lock.js";
import { makeEntry, type IndexEntry } from "./entry.js";
import { decodeMonitor, encodeMonitor, type MonitorState } from "./monitor.js";
import { COLLAPSED, UntrackedCache } from "./untracked-cache.js";

export type { IndexEntry } from "./entry.js";
export { makeEntry, fillStat, copyStat, sizeForIndex } from "./entry.js";

/** Remembered tree ids for unchanged directories ("TREE" extension). */
export class CacheTree {
  /** Index entries covered, or -1 when stale. */
  count = -1;
  oid: Oid | null = null;
  readonly children = new Map<BStr, CacheTree>();

  invalidate(path: BStr): void {
    let at: CacheTree | undefined = this;
    let from = 0;
    while (at) {
      at.count = -1;
      at.oid = null;
      const s = path.indexOf("/", from);
      if (s < 0) {
        at.children.delete(path.slice(from));
        return;
      }
      at = at.children.get(path.slice(from, s));
      from = s + 1;
    }
  }

  static decode(b: Uint8Array, rawsz: number): CacheTree | null {
    let at = 0;
    const node = (): { name: BStr; t: CacheTree } | null => {
      const nul = b.indexOf(0, at);
      if (nul < 0) return null;
      const name = bin(b, at, nul);
      const nl = b.indexOf(10, nul);
      if (nl < 0) return null;
      const m = /^(-?\d+) (\d+)$/.exec(bin(b, nul + 1, nl));
      if (!m) return null;
      at = nl + 1;
      const t = new CacheTree();
      t.count = Number(m[1]);
      if (t.count >= 0) {
        if (at + rawsz > b.length) return null;
        t.oid = toHex(b, at, at + rawsz);
        at += rawsz;
      }
      for (let i = Number(m[2]); i > 0; i--) {
        const c = node();
        if (!c) return null;
        t.children.set(c.name, c.t);
      }
      return { name, t };
    };
    return b.length ? (node()?.t ?? null) : null;
  }

  encode(): Uint8Array {
    const w = new ByteWriter();
    const put = (name: BStr, t: CacheTree): void => {
      w.str(`${name}\0${t.count} ${t.children.size}\n`);
      if (t.count >= 0) w.hex(t.oid!);
      const kids = [...t.children].sort((a, b) => a[0].length - b[0].length || (a[0] < b[0] ? -1 : 1));
      for (const [n, c] of kids) put(n, c);
    };
    put("", this);
    return w.done();
  }
}

/** What a path looked like before its conflict was resolved ("REUC" extension). */
export interface ResolveUndo {
  modes: [number, number, number];
  oids: [Oid | null, Oid | null, Oid | null];
}

const EXT = (s: string): number => (s.charCodeAt(0) << 24) | (s.charCodeAt(1) << 16) | (s.charCodeAt(2) << 8) | s.charCodeAt(3);

/** core.untrackedCache; null leaves things as they are. */
export function untrackedSetting(config: Config): boolean | null {
  const v = config.get("core.untrackedcache");
  if (v !== null) return parseBool(v);
  return config.has("core.untrackedcache") || config.bool("feature.manyfiles", false) ? true : null;
}

/** An empty cache for the work tree of a repository, suited to what `git status` shows by default. */
export function newUntrackedCache(repo: Repository, flags = repo.config.get("status.showuntrackedfiles") === "all" ? 0 : COLLAPSED): UntrackedCache {
  return new UntrackedCache([untrackedPlace(repo)], flags);
}
export const untrackedPlace = (repo: Repository): BStr => `Location ${repo.requireWorkTree()}, system ${repo.ctx.platform.facts().system}`;

export class Index {
  entries: IndexEntry[] = [];
  version = 2;
  /** Modification time of the file we read; entries at or after it may hide later edits. */
  timeSec = 0;
  timeNsec = 0;
  cacheTree: CacheTree | null = null;
  resolveUndo: Map<BStr, ResolveUndo> | null = null;
  /** Extensions carried through untouched, by signature. */
  readonly extra = new Map<string, Uint8Array>();
  /** The shared index file this one builds on, by its checksum. */
  get sharedBase(): Oid | null {
    const { rawsz, nullOid } = this.repo.algo;
    const link = this.extra.get("link");
    const oid = link && link.length >= rawsz ? toHex(link, 0, rawsz) : nullOid;
    return oid === nullOid ? null : oid;
  }
  /** Something changed since it was read. */
  changed = false;
  /** Trailing checksum of the file we read. */
  checksum: Oid | null = null;
  /** Whether a file existed. */
  existed = false;
  /** Directory entries of a sparse index are present. */
  sparse = false;

  constructor(
    readonly repo: Repository,
    readonly path: BStr,
  ) {}

  // ---- reading

  static read(repo: Repository, path: BStr, check = false): Index {
    const ix = new Index(repo, path);
    const { fs } = repo.ctx;
    const st = fs.stat(path);
    const data = readOrNull(fs, path);
    if (data === null) {
      followUntrackedSetting(ix);
      return ix;
    }
    if (st) ix.remember(st);
    ix.existed = true;
    ix.decode(data, check);
    followUntrackedSetting(ix);
    return ix;
  }

  /** `check`: also compare the checksum, and refuse entries that are out of order. */
  decode(b: Uint8Array, check = false): void {
    const { algo, ctx } = this.repo;
    const raw = algo.rawsz;
    const { workTree } = this.repo;
    const shown = workTree !== null && this.path.startsWith(workTree + "/") ? this.path.slice(workTree.length + 1) : this.path;
    if (b.length === 0) throw fatal(`${shown}: index file smaller than expected`, "INDEX_CORRUPT");
    if (b.length < 12 + raw) throw fatal(`${shown}: index file smaller than expected`, "INDEX_CORRUPT");
    const bad = (why: string): GitError => {
      ctx.error(why);
      return fatal("index file corrupt", "INDEX_CORRUPT");
    };
    if (u32(b, 0) !== 0x44495243) throw bad(`bad signature 0x${[...b.subarray(0, 4)].map((c) => c.toString(16).padStart(2, "0")).reverse().join("")}`);
    this.version = u32(b, 4);
    if (this.version < 2 || this.version > 4) throw bad(`bad index version ${this.version}`);
    const stored = toHex(b, b.length - raw);
    this.checksum = stored;
    if (check && stored !== algo.nullOid) {
      if (ctx.platform.hash(algo.name, b.subarray(0, b.length - raw)) !== stored) throw bad("bad index file sha1 signature");
    }
    const n = u32(b, 8);
    const entries: IndexEntry[] = new Array(n);
    let at = 12;
    let prev = "";
    let sorted = true;
    const v4 = this.version === 4;
    for (let i = 0; i < n; i++) {
      const start = at;
      const flags = u16(b, at + 40 + raw);
      let ext = 0;
      let p = at + 42 + raw;
      if (flags & 0x4000) {
        if (this.version < 3) throw fatal("Unknown index entry format 0x4000", "INDEX_CORRUPT");
        ext = u16(b, p);
        p += 2;
        if (ext & ~0x6000) throw fatal(`Unknown index entry format 0x${(ext * 65536).toString(16)}`, "INDEX_CORRUPT");
      }
      let name: BStr;
      if (v4) {
        let c = b[p++]!;
        let strip = c & 0x7f;
        while (c & 0x80) {
          c = b[p++]!;
          strip = (strip + 1) * 128 + (c & 0x7f);
        }
        if (strip > prev.length) throw fatal(`malformed name field in the index, near path '${prev}'`, "INDEX_CORRUPT");
        const nul = b.indexOf(0, p);
        name = prev.slice(0, prev.length - strip) + bin(b, p, nul);
        prev = name;
        at = nul + 1;
      } else {
        const len = flags & 0xfff;
        const nul = len === 0xfff ? b.indexOf(0, p) : p + len;
        name = bin(b, p, nul);
        // NUL padding to a multiple of eight, at least one byte.
        at = start + ((nul - start + 8) & ~7);
      }
      if (at > b.length - raw) throw fatal(`malformed index: entry ${i} runs past the end`, "INDEX_CORRUPT");
      const mode = u32(b, start + 24);
      entries[i] = {
        path: name,
        mode,
        oid: toHex(b, start + 40, start + 40 + raw),
        stage: (flags >> 12) & 3,
        ctimeSec: u32(b, start),
        ctimeNsec: u32(b, start + 4),
        mtimeSec: u32(b, start + 8),
        mtimeNsec: u32(b, start + 12),
        dev: u32(b, start + 16),
        ino: u32(b, start + 20),
        uid: u32(b, start + 28),
        gid: u32(b, start + 32),
        size: u32(b, start + 36),
        assumeValid: (flags & 0x8000) !== 0,
        skipWorktree: (ext & 0x4000) !== 0,
        intentToAdd: (ext & 0x2000) !== 0,
      };
      if ((mode & S_IFMT) === 0o040000) this.sparse = true;
      const q = entries[i - 1];
      if (!q || q.path < name) continue;
      if (q.path > name || q.stage > entries[i]!.stage) sorted = false;
      if (!check) continue;
      if (q.path > name) throw fatal("unordered stage entries in index", "INDEX_CORRUPT");
      if (q.stage === 0) throw fatal(`multiple stage entries for merged file '${name}'`, "INDEX_CORRUPT");
      if (q.stage > entries[i]!.stage) throw fatal(`unordered stage entries for '${name}'`, "INDEX_CORRUPT");
    }
    if (!sorted) entries.sort(byPathAndStage);
    this.entries = entries;
    while (at + 8 <= b.length - raw) {
      const sig = bin(b, at, at + 4);
      const len = u32(b, at + 4);
      const body = b.subarray(at + 8, at + 8 + len);
      if (at + 8 + len > b.length - raw) throw bad("index extension runs past the end");
      this.extension(sig, body);
      at += 8 + len;
    }
  }

  private extension(sig: string, body: Uint8Array): void {
    switch (sig) {
      case "TREE":
        this.cacheTree = CacheTree.decode(body, this.repo.algo.rawsz);
        return;
      case "REUC":
        this.resolveUndo = this.decodeUndo(body);
        return;
      case "UNTR":
        this.storedUntracked = { data: body.slice(), paths: this.paths() };
        return;
      case "FSMN":
        this.monitor = decodeMonitor(body, this.entries);
        return;
      case "EOIE":
      case "IEOT":
        return;
      case "sdir":
        this.sparse = true;
        return;
      default:
        // Capital letters mark extensions that may be ignored.
        if (!/^[A-Z]/.test(sig) && sig !== "link") throw fatal(`index uses ${sig} extension, which we do not understand`, "INDEX_CORRUPT");
        this.extra.set(sig, body.slice());
    }
  }

  private decodeUndo(b: Uint8Array): Map<BStr, ResolveUndo> {
    const out = new Map<BStr, ResolveUndo>();
    const raw = this.repo.algo.rawsz;
    let at = 0;
    while (at < b.length) {
      const nul = b.indexOf(0, at);
      if (nul < 0) break;
      const path = bin(b, at, nul);
      at = nul + 1;
      const u: ResolveUndo = { modes: [0, 0, 0], oids: [null, null, null] };
      for (let i = 0; i < 3; i++) {
        const e = b.indexOf(0, at);
        u.modes[i] = parseInt(bin(b, at, e), 8);
        at = e + 1;
      }
      for (let i = 0; i < 3; i++) {
        if (!u.modes[i]) continue;
        u.oids[i] = toHex(b, at, at + raw);
        at += raw;
      }
      out.set(path, u);
    }
    return out;
  }

  // ---- lookup

  /** Position of (path, stage), or where it would go as ~position. */
  find(path: BStr, stage = 0): number {
    const { entries } = this;
    let lo = 0;
    let hi = entries.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const e = entries[mid]!;
      if (e.path < path || (e.path === path && e.stage < stage)) lo = mid + 1;
      else hi = mid;
    }
    const e = entries[lo];
    return e && e.path === path && e.stage === stage ? lo : ~lo;
  }
  /** Merged entry for a path. */
  get(path: BStr, stage = 0): IndexEntry | null {
    const i = this.find(path, stage);
    return i < 0 ? null : this.entries[i]!;
  }
  /** Any entry for a path, merged or not. */
  has(path: BStr): boolean {
    const i = this.find(path);
    return i >= 0 || this.entries[~i]?.path === path;
  }
  /** First position whose path is not before `path`. */
  position(path: BStr): number {
    const i = this.find(path, 0);
    return i < 0 ? ~i : i;
  }
  /** Whether anything lies below a directory (given without a trailing slash). */
  hasDir(dir: BStr): boolean {
    const p = dir + "/";
    return this.entries[this.position(p)]?.path.startsWith(p) ?? false;
  }
  /** Entries below a directory; "" is everything. */
  under(dir: BStr): IndexEntry[] {
    if (dir === "") return this.entries;
    const p = dir + "/";
    const from = this.position(p);
    let to = from;
    while (to < this.entries.length && this.entries[to]!.path.startsWith(p)) to++;
    return this.entries.slice(from, to);
  }
  stages(path: BStr): [IndexEntry | null, IndexEntry | null, IndexEntry | null] {
    return [this.get(path, 1), this.get(path, 2), this.get(path, 3)];
  }
  unmerged(): boolean {
    return this.entries.some((e) => e.stage !== 0);
  }

  // ---- changes

  touch(path: BStr): void {
    this.changed = true;
    this.cacheTree?.invalidate(path);
  }

  /**
   * Put an entry in place. A merged entry replaces all stages of its path, and
   * whatever stood in the way as a file or directory goes. Returns false when
   * `replace` is off and something was in the way.
   */
  add(e: IndexEntry, opts: { replace?: boolean; keepUndo?: boolean } = {}): boolean {
    const replace = opts.replace ?? true;
    let i = this.find(e.path, e.stage);
    if (i >= 0) {
      this.entries[i] = e;
      this.touch(e.path);
      return true;
    }
    i = ~i;
    if (e.stage === 0) {
      let n = 0;
      while (this.entries[i + n]?.path === e.path) n++;
      if (n > 0) {
        if (!opts.keepUndo) this.recordUndo(e.path);
        this.entries.splice(i, n);
      }
    }
    if (!this.clearWay(e, replace)) return false;
    i = this.find(e.path, e.stage);
    this.entries.splice(~i, 0, e);
    this.touch(e.path);
    return true;
  }

  /** `add` for many merged entries at once. */
  addMany(list: IndexEntry[]): void {
    if (list.length < 64) {
      for (const e of list) this.add(e);
      return;
    }
    const fresh = new Map(list.map((e) => [e.path, e]));
    for (const e of fresh.values()) {
      this.clearWay(e, true);
      if (this.get(e.path) === null && this.has(e.path)) this.recordUndo(e.path);
      this.touch(e.path);
    }
    this.entries = this.entries.filter((e) => !fresh.has(e.path)).concat([...fresh.values()]);
    this.entries.sort(byPathAndStage);
  }

  /** Remove a file where `e` needs a directory, or a directory where it needs a file. */
  private clearWay(e: IndexEntry, replace: boolean): boolean {
    for (let s = e.path.indexOf("/"); s > 0; s = e.path.indexOf("/", s + 1)) {
      const up = e.path.slice(0, s);
      let i = this.position(up);
      while (this.entries[i]?.path === up) {
        if (this.entries[i]!.stage === e.stage) {
          if (!replace) return false;
          this.touch(up);
          this.entries.splice(i, 1);
        } else i++;
      }
    }
    const p = e.path + "/";
    const from = this.position(p);
    let k = from;
    while (this.entries[k]?.path.startsWith(p)) {
      if (this.entries[k]!.stage === e.stage) {
        if (!replace) return false;
        this.touch(this.entries[k]!.path);
        this.entries.splice(k, 1);
      } else k++;
    }
    return true;
  }

  /** Drop every stage of a path. True when something was there. */
  remove(path: BStr, opts: { keepUndo?: boolean } = {}): boolean {
    const i = this.position(path);
    let n = 0;
    while (this.entries[i + n]?.path === path) n++;
    if (n === 0) return false;
    if (!opts.keepUndo) this.recordUndo(path);
    this.entries.splice(i, n);
    this.touch(path);
    return true;
  }

  /** `remove` for many paths at once. */
  removeMany(paths: readonly BStr[]): void {
    if (paths.length < 64) {
      for (const p of paths) this.remove(p);
      return;
    }
    const gone = new Set(paths);
    for (const p of gone) {
      this.recordUndo(p);
      this.touch(p);
    }
    this.entries = this.entries.filter((e) => !gone.has(e.path));
  }

  /** Remember the stages of a path that is about to be resolved. */
  recordUndo(path: BStr): void {
    const st = this.stages(path);
    if (!st.some((x) => x)) return;
    (this.resolveUndo ??= new Map()).set(path, {
      modes: [st[0]?.mode ?? 0, st[1]?.mode ?? 0, st[2]?.mode ?? 0],
      oids: [st[0]?.oid ?? null, st[1]?.oid ?? null, st[2]?.oid ?? null],
    });
    this.changed = true;
  }
  /** Bring back the stages a path had before it was resolved. False when they are not known. */
  unresolve(path: BStr): boolean {
    const u = this.resolveUndo?.get(path);
    if (!u) return false;
    this.remove(path, { keepUndo: true });
    for (const i of [0, 1, 2]) if (u.modes[i]) this.add(makeEntry(path, u.modes[i]!, u.oids[i]!, i + 1), { keepUndo: true });
    this.resolveUndo!.delete(path);
    this.changed = true;
    return true;
  }
  clearUndo(): void {
    if (this.resolveUndo) this.changed = true;
    this.resolveUndo = null;
  }

  /** Swap in a whole new list, sorted here. */
  replaceAll(entries: IndexEntry[]): void {
    entries.sort(byPathAndStage);
    this.entries = entries;
    this.changed = true;
    this.cacheTree = null;
  }

  /** Set while a file system monitor tells what changed. */
  monitor: MonitorState | null = null;
  /** Asks the monitor. This waits until the state of a file matters. */
  pendingMonitor: (() => void) | null = null;
  askMonitor(): void {
    const ask = this.pendingMonitor;
    if (!ask) return;
    this.pendingMonitor = null;
    ask();
  }

  // ---- untracked files

  /** The untracked cache as it was read, and the paths that were tracked then. */
  private storedUntracked: { data: Uint8Array; paths: BStr[] } | null = null;
  private untrackedCache: { cache: UntrackedCache; paths: BStr[] } | null = null;

  /** What is known about untracked files, in line with the entries as they are now. */
  get untracked(): UntrackedCache | null {
    const s = this.storedUntracked;
    if (s) {
      const cache = UntrackedCache.decode(s.data, this.repo.algo);
      this.untrackedCache = cache && { cache, paths: s.paths };
      this.storedUntracked = null;
    }
    const u = this.untrackedCache;
    if (!u) return null;
    const { entries } = this;
    let changed = false;
    const forget = (path: BStr): void => {
      u.cache.forget(path);
      changed = true;
    };
    let i = 0;
    for (const then of u.paths) {
      for (; i < entries.length && entries[i]!.path < then; i++) forget(entries[i]!.path);
      if (entries[i]?.path !== then) forget(then);
      else while (entries[i]?.path === then) i++;
    }
    for (; i < entries.length; i++) forget(entries[i]!.path);
    if (changed) u.paths = this.paths();
    return u.cache;
  }
  set untracked(cache: UntrackedCache | null) {
    this.storedUntracked = null;
    this.untrackedCache = cache && { cache, paths: this.paths() };
  }
  get hasUntracked(): boolean {
    return this.storedUntracked !== null || this.untrackedCache !== null;
  }
  private paths(): BStr[] {
    return this.entries.map((e) => e.path);
  }
  private encodeUntracked(): Uint8Array | null {
    const { storedUntracked: s, entries } = this;
    if (s && s.paths.length === entries.length && s.paths.every((p, i) => entries[i]!.path === p)) return s.data;
    return this.untracked?.encode(this.repo.algo.rawsz) ?? null;
  }

  clone(): Index {
    const c = new Index(this.repo, this.path);
    c.entries = this.entries.map((e) => ({ ...e }));
    c.version = this.version;
    c.timeSec = this.timeSec;
    c.timeNsec = this.timeNsec;
    c.resolveUndo = this.resolveUndo ? new Map(this.resolveUndo) : null;
    c.existed = this.existed;
    c.sparse = this.sparse;
    c.changed = this.changed;
    for (const [k, v] of this.extra) c.extra.set(k, v);
    this.askMonitor();
    c.monitor = this.monitor && { ...this.monitor };
    const data = this.encodeUntracked();
    if (data) c.storedUntracked = { data, paths: this.paths() };
    return c;
  }

  // ---- trees

  /** Say why no trees can be made of this index. */
  private refuse(reasons: readonly string[]): void {
    if (!reasons.length) return;
    for (const s of reasons.slice(0, 10)) this.repo.ctx.err(s + "\n");
    if (reasons.length > 10) this.repo.ctx.err("...\n");
    throw new GitError("INDEX_CONFLICT", "error building trees");
  }
  /** Files with the name of a directory, which only broken programs write. */
  private doubles(): string[] {
    const { entries } = this;
    const out: string[] = [];
    let last: BStr = "";
    entries.forEach((e, i) => {
      const slash = e.path.lastIndexOf("/");
      if (slash < 0) return;
      const dir = e.path.slice(0, slash);
      if (dir === last) return;
      last = dir;
      for (let s = slash; s > 0; s = e.path.lastIndexOf("/", s - 1)) {
        const file = this.find(e.path.slice(0, s));
        if (file >= 0 && file < i) out.push(`You have both ${e.path.slice(0, s)} and ${e.path}`);
      }
    });
    return out;
  }

  /** Store the trees this index describes. Throws when entries are unmerged or objects are missing. */
  writeTree(opts: { missingOk?: boolean; prefix?: BStr; dryRun?: boolean } = {}): Oid {
    const { repo } = this;
    const { entries } = this;
    this.refuse(entries.filter((e) => e.stage !== 0).map((e) => `${e.path}: unmerged (${e.oid})`));
    this.refuse(this.doubles());
    const build = (from: number, prefix: BStr, node: CacheTree): number => {
      if (node.count >= 0 && node.oid && (opts.dryRun || repo.odb.has(node.oid, true))) return from + node.count;
      const list: TreeEntry[] = [];
      let i = from;
      const live = new Set<BStr>();
      while (i < entries.length) {
        const e = entries[i]!;
        if (!e.path.startsWith(prefix)) break;
        const slash = e.path.indexOf("/", prefix.length);
        if (slash >= 0 && !((e.mode & S_IFMT) === 0o040000 && slash === e.path.length - 1)) {
          const name = e.path.slice(prefix.length, slash);
          let sub = node.children.get(name);
          if (!sub) node.children.set(name, (sub = new CacheTree()));
          live.add(name);
          const next = build(i, e.path.slice(0, slash + 1), sub);
          i = next;
          // A directory holding only intent-to-add files has no tree yet.
          if (sub.oid !== repo.algo.emptyTree) list.push({ mode: MODE_TREE, name, oid: sub.oid! });
          continue;
        }
        i++;
        if ((e.mode & S_IFMT) === 0o040000) {
          list.push({ mode: MODE_TREE, name: e.path.slice(prefix.length, -1), oid: e.oid });
          continue;
        }
        if (e.intentToAdd) continue;
        if (!opts.missingOk && (e.mode & S_IFMT) !== S_IFGITLINK && !repo.odb.has(e.oid)) {
          throw new GitError("OBJECT_NOT_FOUND", `invalid object ${modeStr(e.mode)} ${e.oid} for '${e.path}'`);
        }
        list.push({ mode: e.mode, name: e.path.slice(prefix.length), oid: e.oid });
      }
      for (const k of [...node.children.keys()]) if (!live.has(k)) node.children.delete(k);
      const data = encodeTree(list);
      node.oid = opts.dryRun ? repo.odb.hash("tree", data) : repo.odb.write("tree", data);
      const pending = entries.slice(from, i).some((e) => e.intentToAdd);
      node.count = i - from;
      if (pending) node.count = -1;
      return i;
    };
    const root = (this.cacheTree ??= new CacheTree());
    const before = root.count;
    repo.odb.transaction(() => build(0, "", root));
    if (before !== root.count) this.cacheChanged = true;
    const top = root.oid!;
    if (!opts.prefix) return top;
    const e = this.repo.treeEntry(top, opts.prefix.replace(/\/+$/, ""));
    if (!e || modeType(e.mode) !== "tree") throw fatal(`git-write-tree: prefix ${opts.prefix} not found`);
    return e.oid;
  }
  /** Only the remembered tree ids changed, which is worth saving but not required. */
  cacheChanged = false;

  /** Load a tree's files, merged, without touching the work tree. */
  static fromTree(repo: Repository, tree: Oid, path = repo.indexPath, prefix: BStr = ""): Index {
    const ix = new Index(repo, path);
    const walk = (t: Oid, p: BStr): void => {
      for (const e of repo.tree(t)) {
        if (modeType(e.mode) === "tree") walk(e.oid, `${p}${e.name}/`);
        else ix.entries.push(makeEntry(p + e.name, canonIndexMode(e.mode), e.oid));
      }
    };
    walk(tree, prefix);
    ix.entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    ix.changed = true;
    return ix;
  }

  // ---- writing

  encode(): Uint8Array {
    const { algo, ctx } = this.repo;
    const raw = algo.rawsz;
    const needExt = this.entries.some((e) => e.skipWorktree || e.intentToAdd);
    let version = this.version;
    if (version === 2 && needExt) version = 3;
    if (version === 3 && !needExt) version = 2;
    this.version = version;
    const w = new ByteWriter(this.entries.length * 96 + 1024);
    w.u32(0x44495243).u32(version).u32(this.entries.length);
    let prev = "";
    for (const e of this.entries) {
      const start = w.length;
      w.u32(e.ctimeSec).u32(e.ctimeNsec).u32(e.mtimeSec).u32(e.mtimeNsec).u32(e.dev).u32(e.ino).u32(e.mode).u32(e.uid).u32(e.gid).u32(e.size).hex(e.oid);
      const ext = (e.skipWorktree ? 0x4000 : 0) | (e.intentToAdd ? 0x2000 : 0);
      w.u16((e.assumeValid ? 0x8000 : 0) | (ext ? 0x4000 : 0) | (e.stage << 12) | Math.min(e.path.length, 0xfff));
      if (ext) w.u16(ext);
      if (version === 4) {
        let same = 0;
        const max = Math.min(prev.length, e.path.length);
        while (same < max && prev.charCodeAt(same) === e.path.charCodeAt(same)) same++;
        let strip = prev.length - same;
        const bytes = [strip & 0x7f];
        while ((strip = Math.floor(strip / 128)) > 0) bytes.unshift(0x80 | (--strip & 0x7f));
        for (const x of bytes) w.byte(x);
        w.str(e.path.slice(same)).byte(0);
        prev = e.path;
      } else {
        w.str(e.path);
        for (let pad = 8 - ((w.length - start) & 7); pad > 0; pad--) w.byte(0);
      }
    }
    const ext = (sig: string, body: Uint8Array): void => void w.str(sig).u32(body.length).bytes(body);
    const link = this.extra.get("link");
    if (link) ext("link", link);
    if (this.cacheTree) ext("TREE", this.cacheTree.encode());
    if (this.resolveUndo?.size) ext("REUC", this.encodeUndo());
    const untracked = this.encodeUntracked();
    if (untracked) ext("UNTR", untracked);
    if (this.monitor) ext("FSMN", encodeMonitor(this.monitor.token, this.entries));
    for (const [k, v] of this.extra) if (k !== "link") ext(k, v);
    if (this.sparse) ext("sdir", new Uint8Array(0));
    const skip = this.repo.config.bool("index.skiphash", this.repo.config.bool("feature.manyfiles", false));
    const body = w.view();
    if (skip) w.bytes(new Uint8Array(raw));
    else w.hex(ctx.platform.hash(algo.name, body));
    return w.done();
  }

  private encodeUndo(): Uint8Array {
    const w = new ByteWriter();
    for (const [path, u] of [...this.resolveUndo!].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      w.str(path + "\0");
      for (const m of u.modes) w.str(m.toString(8) + "\0");
      for (let i = 0; i < 3; i++) if (u.modes[i]) w.hex(u.oids[i]!);
    }
    return w.done();
  }

  lock(timeoutMs = 0): LockFile {
    return LockFile.take(this.repo.ctx, this.path, { timeoutMs });
  }

  /** Hook run before entries are written, e.g. to mark racy entries. Installed by the work-tree layer. */
  beforeWrite: ((ix: Index) => void) | null = null;

  /** Fill a lock file without committing it, for hooks and editors that look at the coming index. */
  draftTo(lock: LockFile): void {
    this.fill(lock);
    lock.closeFile();
    this.announce();
  }
  private fill(lock: LockFile): void {
    this.beforeWrite?.(this);
    lock.write(this.encode());
    this.repo.adjustShared(lock.lockPath, false);
    if (this.repo.fsyncs("index")) lock.sync();
  }

  /** Write through a lock that the caller holds, to `path` when it is not the index's own. */
  writeTo(lock: LockFile, path = this.path): void {
    this.fill(lock);
    lock.commit(path);
    const st = this.repo.ctx.fs.stat(path);
    if (st) this.remember(st);
    this.changed = false;
    this.cacheChanged = false;
    this.existed = true;
    this.announce();
  }
  private announce(): void {
    this.repo.hook("post-index-change", [this.workTreeUpdated ? "1" : "0", this.skipWorktreeUpdated ? "1" : "0"]);
    this.workTreeUpdated = false;
    this.skipWorktreeUpdated = false;
  }
  workTreeUpdated = false;
  skipWorktreeUpdated = false;

  private ino = 0;
  private size = 0;
  private remember(st: Stat): void {
    this.timeSec = st.mtimeSec;
    this.timeNsec = st.mtimeNsec;
    this.ino = st.ino;
    this.size = st.size;
  }
  private replaced(): boolean {
    const st = this.repo.ctx.fs.stat(this.path);
    if (!st) return this.existed;
    return st.mtimeSec !== this.timeSec || st.mtimeNsec !== this.timeNsec || st.ino !== this.ino || st.size !== this.size;
  }

  /**
   * Save what was learned while reading, if the index can be locked and nobody changed it since.
   * The user may not want this to happen, but some commands do it `always`.
   */
  tryWrite(always = false): void {
    if (!always && !this.repo.ctx.envBool("GIT_OPTIONAL_LOCKS", true)) return;
    let l: LockFile;
    try {
      l = this.lock();
    } catch {
      return;
    }
    try {
      if (!this.replaced()) this.writeTo(l);
    } catch {
      // It was only an optimization.
    } finally {
      l.rollback();
    }
  }

  /** Lock, write and commit in one step. */
  write(): void {
    const l = this.lock();
    try {
      this.writeTo(l);
    } finally {
      l.rollback();
    }
  }
}

/** Add or drop the untracked cache as core.untrackedCache wants it. */
function followUntrackedSetting(ix: Index): void {
  const { repo } = ix;
  const wanted = untrackedSetting(repo.config);
  if (wanted === null || wanted === ix.hasUntracked || (wanted && repo.workTree === null)) return;
  ix.untracked = wanted ? newUntrackedCache(repo) : null;
  if (ix.existed) ix.cacheChanged = true;
}

const byPathAndStage = (a: IndexEntry, b: IndexEntry): number => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.stage - b.stage);

export function canonIndexMode(mode: number): number {
  switch (mode & S_IFMT) {
    case 0o100000: return mode & 0o100 ? 0o100755 : 0o100644;
    case 0o120000: return 0o120000;
    case 0o040000: return 0o040000;
    default: return S_IFGITLINK;
  }
}
