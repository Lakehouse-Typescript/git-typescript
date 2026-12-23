import type { Context } from "../context.js";
import type { HashAlgo, Oid } from "../objects/hash.js";
import { isNullOid } from "../objects/hash.js";
import { bin, cmp, trimEndBytes, type BStr } from "../util/bytes.js";
import { formatTz, parseTz } from "../util/date.js";
import { GitError, isErrno, isMissing } from "../util/errors.js";
import { appendText, exists, isDirectory, mkdirs, readDirOrEmpty, readOrNull, readText, removeEmptyParents, removeFile, removeTree, writeText } from "../util/fsutil.js";
import { LockFile, lockMessage } from "../util/lock.js";
import { dirname } from "../util/paths.js";
import { wildmatch } from "../util/wildmatch.js";
import { RefError, type PackRefsOptions, type PrepareOptions, type Prepared, type RawRef, type RefBackend, type RefChange, type RefRecord, type RefRejection, type ReflogEntry } from "./backend.js";
import { isRootRef, isSafeRefName, isValidRefName, locateRef } from "./names.js";

export interface FilesBackendOptions {
  ctx: Context;
  gitDir: BStr;
  commonDir: BStr;
  algo: HashAlgo;
  /** Paths for messages, relative the way git shows them. */
  show: (path: BStr) => BStr;
  shouldLog: (name: BStr) => boolean;
  lockTimeout: () => number;
  packedLockTimeout: () => number;
  /** Peel an annotated tag for packed-refs; null when it is not a tag. */
  peel: (oid: Oid) => Oid | null;
  adjust?: (path: BStr, isDirectory: boolean) => void;
  fsync?: boolean;
  /** core.preferSymlinkRefs */
  symlinks?: () => boolean;
}

interface PackedRefs {
  /** Sorted by name. */
  list: { name: BStr; oid: Oid; peeled: Oid | null | undefined }[];
  map: Map<BStr, number>;
  stamp: string;
}

const conflict = (msg: string, reason: RefRejection = "refname conflict"): RefError => new RefError(msg, reason);
type Fail = (why: string, reason?: RefRejection) => RefError;

export function parseReflogLine(line: BStr, hexsz: number): ReflogEntry | null {
  const tab = line.indexOf("\t");
  const head = tab < 0 ? line : line.slice(0, tab);
  if (head[hexsz] !== " " || head[2 * hexsz + 1] !== " ") return null;
  const m = /^([^]*>) (\d+) ([+-]\d{4})$/.exec(head.slice(2 * hexsz + 2));
  if (!m) return null;
  return {
    old: head.slice(0, hexsz),
    new: head.slice(hexsz + 1, 2 * hexsz + 1),
    who: m[1]!,
    time: Number(m[2]),
    tz: parseTz(m[3]!),
    message: tab < 0 ? "" : line.slice(tab + 1),
  };
}

/** Collapse whitespace so that a message fits on one reflog line. */
export function cleanReflogMessage(msg: BStr): BStr {
  return trimEndBytes(msg.replace(/[ \t\n\v\f\r]+/g, " "));
}

export function formatReflogLine(e: ReflogEntry): BStr {
  const msg = cleanReflogMessage(e.message);
  return `${e.old} ${e.new} ${e.who} ${e.time} ${formatTz(e.tz)}${msg === "" ? "" : "\t" + msg}\n`;
}

export class FilesBackend implements RefBackend {
  readonly format = "files";
  private packed: PackedRefs | null = null;
  constructor(private readonly o: FilesBackendOptions) {}

  private get fs(): Context["fs"] {
    return this.o.ctx.fs;
  }

  private base(name: BStr): { dir: BStr; name: BStr } {
    const at = locateRef(name);
    switch (at.kind) {
      case "current": return { dir: this.o.gitDir, name: at.name };
      case "other": return { dir: `${this.o.commonDir}/worktrees/${at.worktree}`, name: at.name };
      default: return { dir: this.o.commonDir, name: at.name };
    }
  }
  path(name: BStr): BStr {
    const b = this.base(name);
    return `${b.dir}/${b.name}`;
  }
  private logPath(name: BStr): BStr {
    const b = this.base(name);
    return `${b.dir}/logs/${b.name}`;
  }
  private get packedPath(): BStr {
    return this.o.commonDir + "/packed-refs";
  }

  init(): void {
    mkdirs(this.fs, this.o.commonDir);
    for (const d of ["refs", "refs/heads", "refs/tags"]) mkdirs(this.fs, `${this.o.commonDir}/${d}`, (made) => this.o.adjust?.(made, true));
    this.o.adjust?.(`${this.o.commonDir}/refs`, true);
  }

  // ---- reading

  private loadPacked(): PackedRefs {
    const st = this.fs.stat(this.packedPath);
    const stamp = st ? `${st.ino}:${st.size}:${st.mtimeSec}.${st.mtimeNsec}:${st.ctimeSec}.${st.ctimeNsec}` : "none";
    if (this.packed && this.packed.stamp === stamp) return this.packed;
    const list: PackedRefs["list"] = [];
    const text = st ? readText(this.fs, this.packedPath) : null;
    if (text) {
      const hexsz = this.o.algo.hexsz;
      let fully = false;
      let sorted = true;
      let at = 0;
      const bad = (l: BStr): GitError => new GitError("REF_INVALID", `unexpected line in ${this.o.show(this.packedPath)}: ${l}`);
      while (at < text.length) {
        let nl = text.indexOf("\n", at);
        if (nl < 0) throw new GitError("REF_INVALID", `unterminated line in ${this.o.show(this.packedPath)}: ${text.slice(at)}`);
        const c = text.charCodeAt(at);
        if (c === 35) {
          const l = text.slice(at, nl);
          if (l.startsWith("# pack-refs with:")) fully = / fully-peeled /.test(l + " ");
        } else if (c === 94) {
          const last = list[list.length - 1];
          if (!last || nl - at !== hexsz + 1) throw bad(text.slice(at, nl));
          last.peeled = text.slice(at + 1, nl);
        } else {
          if (text.charCodeAt(at + hexsz) !== 32) throw bad(text.slice(at, nl));
          const name = text.slice(at + hexsz + 1, nl);
          if (list.length && list[list.length - 1]!.name >= name) sorted = false;
          list.push({ name, oid: text.slice(at, at + hexsz), peeled: fully ? null : undefined });
        }
        at = nl + 1;
        nl = -1;
      }
      if (!sorted) list.sort((a, b) => cmp(a.name, b.name));
    }
    const map = new Map<BStr, number>();
    list.forEach((e, i) => map.set(e.name, i));
    return (this.packed = { list, map, stamp });
  }

  private parse(name: BStr, text: BStr): RawRef {
    if (text.startsWith("ref:")) return { symref: text.slice(4).replace(/^[ \t\n\r]+/, "").replace(/[ \t\n\r]+$/, "") };
    const { hexsz } = this.o.algo;
    if (/^[0-9a-f]+$/i.test(text.slice(0, hexsz)) && text.length >= hexsz && (text.length === hexsz || /[ \t\n\r]/.test(text[hexsz]!))) {
      return { oid: text.slice(0, hexsz).toLowerCase() };
    }
    throw new GitError("REF_INVALID", `reference broken: ${name}`);
  }

  private readLoose(name: BStr): RawRef | null {
    const path = this.path(name);
    let data: Uint8Array;
    try {
      data = this.fs.readFile(path);
    } catch (e) {
      if (isErrno(e, "ENOENT")) {
        // A dangling symlink is an old-style symbolic ref.
        const st = this.fs.lstat(path);
        if (st && (st.mode & 0o170000) === 0o120000) {
          const t = this.fs.readlink(path);
          if (t.startsWith("refs/") && isValidRefName(t)) return { symref: t };
        }
        return null;
      }
      if (isMissing(e) || isErrno(e, "EISDIR")) return null;
      throw e;
    }
    if (data.length < 4096) {
      const st = this.fs.lstat(path);
      if (st && (st.mode & 0o170000) === 0o120000) {
        const t = this.fs.readlink(path);
        if (t.startsWith("refs/") && isValidRefName(t)) return { symref: t };
      }
    }
    return this.parse(name, bin(data));
  }

  read(name: BStr): RawRef | null {
    const loose = this.readLoose(name);
    if (loose) return loose;
    const at = locateRef(name);
    if (at.kind !== "shared") return null;
    const p = this.loadPacked();
    const i = p.map.get(at.name);
    return i === undefined ? null : { oid: p.list[i]!.oid };
  }

  private walk(dir: BStr, prefix: BStr, want: BStr, out: Map<BStr, RefRecord>): void {
    for (const e of readDirOrEmpty(this.fs, `${dir}/${prefix.slice(0, -1)}`)) {
      if (e.name.startsWith(".") || e.name.endsWith(".lock")) continue;
      const name = prefix + e.name;
      const isDir = e.kind === "dir" || (e.kind === "symlink" && isDirectory(this.fs, `${dir}/${name}`));
      if (isDir) {
        const sub = name + "/";
        if (sub.startsWith(want) || want.startsWith(sub)) this.walk(dir, sub, want, out);
      } else if (name.startsWith(want)) {
        out.set(name, this.record(name));
      }
    }
  }

  private record(name: BStr): RefRecord {
    let raw: RawRef | null;
    try {
      raw = this.readLoose(name);
    } catch (e) {
      if (!(e instanceof GitError)) throw e;
      return { name, oid: null, broken: true };
    }
    if (!raw) return { name, oid: null, broken: true };
    return raw.symref !== undefined ? { name, oid: null, symref: raw.symref } : { name, oid: raw.oid };
  }

  list(prefix: BStr): RefRecord[] {
    if (prefix === "") prefix = "refs/";
    const loose = new Map<BStr, RefRecord>();
    // Start at the deepest directory the prefix names.
    const start = prefix.slice(0, prefix.lastIndexOf("/") + 1) || "refs/";
    this.walk(this.o.commonDir, start, prefix, loose);
    if (this.o.gitDir !== this.o.commonDir) {
      const own = ["refs/bisect/", "refs/worktree/", "refs/rewritten/"];
      for (const n of [...loose.keys()]) if (own.some((d) => n.startsWith(d))) loose.delete(n);
      for (const d of own) {
        if (d.startsWith(prefix)) this.walk(this.o.gitDir, d, prefix, loose);
        else if (prefix.startsWith(d)) this.walk(this.o.gitDir, start, prefix, loose);
      }
    }
    const { list } = this.loadPacked();
    const out: RefRecord[] = [];
    if (list.length) {
      let lo = 0;
      let hi = list.length;
      while (lo < hi) {
        const m = (lo + hi) >>> 1;
        if (list[m]!.name < prefix) lo = m + 1;
        else hi = m;
      }
      for (let i = lo; i < list.length && list[i]!.name.startsWith(prefix); i++) {
        const p = list[i]!;
        if (loose.has(p.name)) continue;
        const r: RefRecord = { name: p.name, oid: p.oid };
        if (p.peeled !== undefined) r.peeled = p.peeled;
        out.push(r);
      }
    }
    if (loose.size === 0) return out;
    out.push(...loose.values());
    return out.sort((a, b) => cmp(a.name, b.name));
  }

  listRoot(): RefRecord[] {
    const out: RefRecord[] = [];
    for (const e of readDirOrEmpty(this.fs, this.o.gitDir)) {
      if (e.kind === "dir" || !isRootRef(e.name)) continue;
      const r = this.record(e.name);
      if (!r.broken) out.push(r);
    }
    return out.sort((a, b) => cmp(a.name, b.name));
  }

  // ---- writing

  /** Another ref in the way: "a" blocks "a/b" and the other way round. */
  private checkRoom(name: BStr, going: Set<BStr>, coming: Set<BStr>, below: Map<BStr, BStr>): void {
    const parts = name.split("/");
    for (let i = 1; i < parts.length; i++) {
      const up = parts.slice(0, i).join("/");
      if (up === "refs" || !up.startsWith("refs/")) continue;
      if (coming.has(up)) throw conflict(`cannot process '${up}' and '${name}' at the same time`);
      if (going.has(up)) continue;
      let there = false;
      try {
        there = this.read(up) !== null;
      } catch {
        there = true;
      }
      if (there) throw conflict(`'${up}' exists; cannot create '${name}'`);
    }
    if (!name.startsWith("refs/")) return;
    const child = below.get(name);
    if (child !== undefined && coming.has(child)) throw conflict(`cannot process '${child}' and '${name}' at the same time`);
    for (const r of this.list(name + "/")) {
      if (!going.has(r.name)) throw conflict(`'${r.name}' exists; cannot create '${name}'`);
    }
  }

  prepare(changes: RefChange[], opts: PrepareOptions = {}): Prepared {
    const locks = new Map<BStr, LockFile>();
    let packedLock: LockFile | null = null;
    let packedNext: PackedRefs["list"] | null = null;
    const release = (): void => {
      for (const l of locks.values()) l.rollback();
      packedLock?.rollback();
    };
    const going = new Set(changes.filter((c) => c.value === null).map((c) => c.name));
    const coming = new Set(changes.filter((c) => c.value).map((c) => c.name));
    const below = new Map<BStr, BStr>();
    for (const n of coming) {
      for (let at = n.lastIndexOf("/"); at > 0; at = n.lastIndexOf("/", at - 1)) {
        const dir = n.slice(0, at);
        if (below.has(dir)) break;
        below.set(dir, n);
      }
    }
    const rejected = new Set<RefChange>();
    try {
      for (const c of changes) {
        if (c.of && rejected.has(c.of)) continue;
        try {
          this.lockChange(c, locks, going, coming, below);
        } catch (e) {
          if (!opts.reject || !(e instanceof RefError)) throw e;
          rejected.add(c);
          coming.delete(c.name);
          going.delete(c.name);
          opts.reject(c, e);
        }
      }
      if (rejected.size) changes = changes.filter((c) => !rejected.has(c) && !(c.of && rejected.has(c.of)));
      const drop = changes.filter((c) => c.value === null && !c.logOnly && this.loadPacked().map.has(locateRef(c.name).name));
      const intoPacked = opts.initial ? changes.filter((c) => c.value?.oid && c.name.startsWith("refs/")) : [];
      if (drop.length || intoPacked.length) {
        packedLock = this.lockPacked();
        const gone = new Set(drop.map((c) => locateRef(c.name).name));
        const cur = this.loadPacked();
        const add = new Map(intoPacked.map((c) => [c.name, c.value!.oid!]));
        packedNext = cur.list.filter((e) => !gone.has(e.name) && !add.has(e.name));
        for (const [name, oid] of add) packedNext.push({ name, oid, peeled: this.o.peel(oid) });
        packedNext.sort((a, b) => cmp(a.name, b.name));
      }
    } catch (e) {
      release();
      throw e;
    }
    return {
      abort: release,
      commit: () => {
        try {
          for (const c of changes) if (c.value && c.log) this.addLog(c);
          for (const c of changes) if (c.logOnly && c.log) this.addLog(c);
          if (packedLock && packedNext) {
            this.writePacked(packedLock, packedNext);
            packedLock = null;
          }
          for (const c of changes) {
            const lock = locks.get(c.name)!;
            const path = this.path(c.name);
            if (c.logOnly || c.value === undefined) {
              lock.rollback();
            } else if (c.value === null) {
              if (!c.keepLog) this.dropLog(c.name);
              removeFile(this.fs, path);
              lock.rollback();
              this.prune(c.name);
            } else if (opts.initial && c.value.oid && c.name.startsWith("refs/")) {
              lock.rollback();
            } else {
              if (c.value.symref !== undefined && this.o.symlinks?.()) {
                removeFile(this.fs, path);
                try {
                  this.fs.symlink(c.value.symref, path);
                  lock.rollback();
                  continue;
                } catch {
                  // fall back to a plain file
                }
              }
              lock.write(c.value.symref !== undefined ? `ref: ${c.value.symref}\n` : `${c.value.oid}\n`);
              if (this.o.fsync) lock.sync();
              if (isDirectory(this.fs, path)) removeEmptyDirs(this.fs, path);
              lock.commit();
              this.o.adjust?.(path, false);
            }
          }
        } finally {
          release();
          this.packed = null;
        }
      },
    };
  }

  /** Take the lock on one ref and make sure that the change fits what is there. */
  private lockChange(c: RefChange, locks: Map<BStr, LockFile>, going: Set<BStr>, coming: Set<BStr>, below: Map<BStr, BStr>): void {
    const fail: Fail = (why, reason) => conflict(`cannot lock ref '${c.via ?? c.name}': ${why}`, reason);
    let cur: RawRef | null = null;
    try {
      cur = this.read(c.name);
    } catch (e) {
      if (!(e instanceof GitError)) throw e;
      if (c.expect !== undefined) throw fail(`unable to resolve reference '${c.name}': reference broken`, "reference does not exist");
    }
    if (c.value && cur === null) {
      try {
        this.checkRoom(c.name, going, coming, below);
      } catch (e) {
        throw e instanceof RefError ? fail(e.message, e.reason) : e;
      }
    }
    if (c.expect !== undefined && !c.logOnly) this.verify(c, cur, fail);
    locks.set(c.name, this.lockRef(this.path(c.name), c, fail));
  }

  private verify(c: RefChange, cur: RawRef | null, fail: Fail): void {
    const want = c.expect!;
    if (want === null) {
      if (cur) throw fail("reference already exists", "reference already exists");
      return;
    }
    if (cur === null) throw fail(`unable to resolve reference '${c.name}'`, "reference does not exist");
    if (want.symref !== undefined) {
      if (cur.symref === undefined) throw fail(`expected symref with target '${want.symref}': but is a regular ref`, "expected symref but found regular ref");
      if (cur.symref !== want.symref) throw fail(`is at ${cur.symref} but expected ${want.symref}`, "incorrect old value provided");
      return;
    }
    if (cur.oid !== want.oid) throw fail(`is at ${cur.oid ?? cur.symref} but expected ${want.oid}`, "incorrect old value provided");
  }

  private lockRef(path: BStr, c: RefChange, fail: Fail): LockFile {
    const { ctx } = this.o;
    const dir = dirname(path);
    for (let attempt = 0; ; attempt++) {
      try {
        return LockFile.take(ctx, path, { timeoutMs: this.o.lockTimeout(), shown: this.o.show(path) });
      } catch (e) {
        const cause = (e as GitError).cause;
        if (isErrno(cause, "ENOENT") && attempt < 3) {
          mkdirs(this.fs, dir, (d) => this.o.adjust?.(d, true));
          continue;
        }
        if (isErrno(cause, "ENOTDIR")) throw fail(lockMessage(this.o.show(path), cause));
        if (e instanceof GitError) throw conflict(`cannot lock ref '${c.via ?? c.name}': ${e.message}`);
        throw e;
      }
    }
  }

  private lockPacked(): LockFile {
    const l = LockFile.take(this.o.ctx, this.packedPath, { timeoutMs: this.o.packedLockTimeout(), shown: this.o.show(this.packedPath) });
    this.packed = null;
    return l;
  }

  private writePacked(lock: LockFile, list: PackedRefs["list"]): void {
    const out: BStr[] = ["# pack-refs with: peeled fully-peeled sorted \n"];
    for (const e of list) {
      out.push(`${e.oid} ${e.name}\n`);
      const peeled = e.peeled === undefined ? this.o.peel(e.oid) : e.peeled;
      if (peeled) out.push(`^${peeled}\n`);
    }
    lock.write(out.join(""));
    if (this.o.fsync) lock.sync();
    lock.commit();
    this.o.adjust?.(this.packedPath, false);
    this.packed = null;
  }

  private prune(name: BStr): void {
    const b = this.base(name);
    if (!b.name.startsWith("refs/")) return;
    const keep = b.name.split("/").slice(0, 2).join("/");
    removeEmptyParents(this.fs, `${b.dir}/${b.name}`, `${b.dir}/${keep}`);
  }

  pack(o: PackRefsOptions): void {
    const lock = this.lockPacked();
    try {
      const cur = this.loadPacked();
      const merged = new Map(cur.list.map((e) => [e.name, e]));
      const prune: { name: BStr; oid: Oid }[] = [];
      const loose = new Map<BStr, RefRecord>();
      this.walk(this.o.commonDir, "refs/", "refs/", loose);
      const match = (pats: BStr[], n: BStr): boolean => pats.some((p) => wildmatch(p, n));
      for (const r of loose.values()) {
        if (r.broken || r.symref !== undefined || !r.oid) continue;
        if (locateRef(r.name).kind !== "shared") continue;
        const wanted =
          !(o.exclude && match(o.exclude, r.name)) &&
          (o.all || (o.include?.length ? match(o.include, r.name) : r.name.startsWith("refs/tags/")) || merged.has(r.name));
        if (!wanted) continue;
        merged.set(r.name, { name: r.name, oid: r.oid, peeled: this.o.peel(r.oid) });
        prune.push({ name: r.name, oid: r.oid });
      }
      this.writePacked(lock, [...merged.values()].sort((a, b) => cmp(a.name, b.name)));
      if (o.prune === false) return;
      for (const p of prune) {
        const path = this.path(p.name);
        let l: LockFile;
        try {
          l = LockFile.take(this.o.ctx, path);
        } catch {
          continue;
        }
        const now = readText(this.fs, path);
        if (now !== null && now.trim() === p.oid) removeFile(this.fs, path);
        l.rollback();
        this.prune(p.name);
      }
    } finally {
      lock.rollback();
    }
  }

  // ---- reflogs

  hasReflog(name: BStr): boolean {
    const s = this.fs.stat(this.logPath(name));
    return s !== null && (s.mode & 0o170000) === 0o100000;
  }

  readReflog(name: BStr): ReflogEntry[] {
    const data = readOrNull(this.fs, this.logPath(name));
    if (!data) return [];
    const out: ReflogEntry[] = [];
    for (const l of bin(data).split("\n")) {
      if (l === "") continue;
      const e = parseReflogLine(l, this.o.algo.hexsz);
      if (e) out.push(e);
    }
    return out;
  }

  private addLog(c: RefChange): void {
    const path = this.logPath(c.name);
    const line = formatReflogLine(c.log!);
    if (!this.hasReflog(c.name)) {
      if (!c.forceLog && !this.o.shouldLog(c.name)) return;
      if (isDirectory(this.fs, path)) {
        removeEmptyDirs(this.fs, path);
        if (isDirectory(this.fs, path)) throw conflict(`cannot update the ref '${c.name}': unable to append to '${this.o.show(path)}': Is a directory`);
      }
      try {
        mkdirs(this.fs, dirname(path), (d) => this.o.adjust?.(d, true));
      } catch (e) {
        if (!isErrno(e, "ENOTDIR", "EEXIST")) throw e;
        throw conflict(`cannot update the ref '${c.name}': unable to create directory for '${this.o.show(path)}': Not a directory`);
      }
    }
    try {
      appendText(this.fs, path, line);
    } catch (e) {
      throw conflict(`cannot update the ref '${c.name}': unable to append to '${this.o.show(path)}': ${(e as Error).message}`);
    }
    this.o.adjust?.(path, false);
  }

  private dropLog(name: BStr): void {
    const b = this.base(name);
    const path = this.logPath(name);
    const st = this.fs.lstat(path);
    if (!st || (st.mode & 0o170000) === 0o040000) return;
    removeFile(this.fs, path);
    const keep = b.name.split("/").slice(0, 2).join("/");
    if (b.name.startsWith("refs/")) removeEmptyParents(this.fs, path, `${b.dir}/logs/${keep}`);
  }

  writeReflog(name: BStr, entries: ReflogEntry[] | null): void {
    if (entries === null) {
      this.dropLog(name);
      return;
    }
    const path = this.logPath(name);
    mkdirs(this.fs, dirname(path), (d) => this.o.adjust?.(d, true));
    const tmp = path + ".lock";
    writeText(this.fs, tmp, entries.map(formatReflogLine).join(""));
    this.fs.rename(tmp, path);
    this.o.adjust?.(path, false);
  }

  listReflogs(): BStr[] {
    const out: BStr[] = [];
    const walk = (dir: BStr, prefix: BStr, own: boolean): void => {
      for (const e of readDirOrEmpty(this.fs, dir)) {
        if (e.name.startsWith(".") || e.name.endsWith(".lock")) continue;
        const name = prefix + e.name;
        if (e.kind === "dir") walk(`${dir}/${e.name}`, name + "/", own);
        else if (locateRef(name).kind === (own ? "current" : "shared") && isSafeRefName(name)) out.push(name);
      }
    };
    walk(this.o.gitDir + "/logs", "", true);
    walk(this.o.commonDir + "/logs", "", false);
    return out.sort(cmp);
  }
}

function removeEmptyDirs(fs: Context["fs"], path: BStr): void {
  if (!exists(fs, path)) return;
  let empty = true;
  const look = (d: BStr): void => {
    for (const e of fs.readdir(d)) {
      if (e.kind === "dir") look(`${d}/${e.name}`);
      else empty = false;
    }
  };
  look(path);
  if (empty) removeTree(fs, path);
}

export { isNullOid };
