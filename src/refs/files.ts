import type { Context } from "../context.js";
import type { HashAlgo, Oid } from "../objects/hash.js";
import { bin, cmp, trimEndBytes, type BStr } from "../util/bytes.js";
import { formatTz, parseTz } from "../util/date.js";
import { GitError, isErrno, isMissing, strerror } from "../util/errors.js";
import { appendText, exists, isDirectory, mkdirs, readDirOrEmpty, readOrNull, readText, removeEmptyParents, removeFile, removeTree } from "../util/fsutil.js";
import { LockFile } from "../util/lock.js";
import { dirname } from "../util/paths.js";
import { wildmatch } from "../util/wildmatch.js";
import { askHook, cleanReflogMessage, parseRef, RefRejected, type PackRefsOptions, type RawRef, type RefBackend, type RefChange, type ReflogEdit, type RefHook, type RefRecord, type RefSession, type ReflogEntry, type SessionOptions, StorageError } from "./backend.js";
import { PackedRefs, type PackedEdit, type PackedRef } from "./packed.js";
import { isPseudoRef, isRootRef, isSafeRefName, isValidRefName, locateRef } from "./names.js";

export interface FilesBackendOptions {
  ctx: Context;
  gitDir: BStr;
  commonDir: BStr;
  algo: HashAlgo;
  /** Paths for messages, relative the way git shows them. */
  show: (path: BStr) => BStr;
  shouldLog: (name: BStr) => boolean;
  /** Complain about settings with impossible values before anything changes. */
  checkSettings: () => void;
  lockTimeout: () => number;
  packedLockTimeout: () => number;
  /** Refs to objects that are gone stay as they are; says so. */
  exists: (r: { name: BStr; oid: Oid }) => boolean;
  /** Peel an annotated tag for packed-refs; null when it is not a tag. */
  peel: (oid: Oid) => Oid | null;
  adjust?: (path: BStr, isDirectory: boolean) => void;
  fsync?: boolean;
  hook?: RefHook;
  /** core.preferSymlinkRefs */
  symlinks?: () => boolean;
}

interface Held {
  lock: LockFile;
  /** Directories came into being for the lock, so they may be left empty. */
  madeDirs: boolean;
  value: RawRef | null;
}

const SYMLINK_ADVICE = `hint: The use of symbolic links for symbolic refs is deprecated
hint: and will be removed in Git 3.0. The configuration that
hint: tells Git to use them is thus going away. You can unset
hint: it with:
hint:
hint:\tgit config unset core.preferSymlinkRefs
hint:
hint: Git will then use the textual symref format instead.
`;

const conflict = (msg: string): GitError => new GitError("REF_CONFLICT", msg);
const unresolved = (name: BStr): RefRejected => new RefRejected("reference does not exist", `unable to resolve reference '${name}'`);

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

/** Rewritten logs have a tab even where there is no message. */
export function formatReflogLine(e: ReflogEntry, tab = false): BStr {
  const msg = cleanReflogMessage(e.message);
  return `${e.old} ${e.new} ${e.who} ${e.time} ${formatTz(e.tz)}${msg === "" && !tab ? "" : "\t" + msg}\n`;
}

export class FilesBackend implements RefBackend {
  readonly format = "files";
  private readonly packed: PackedRefs;
  private warned = false;
  constructor(private readonly o: FilesBackendOptions) {
    this.packed = new PackedRefs(o);
  }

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

  init(): void {
    mkdirs(this.fs, this.o.commonDir);
    for (const d of ["refs", "refs/heads", "refs/tags"]) mkdirs(this.fs, `${this.o.commonDir}/${d}`, (made) => this.o.adjust?.(made, true));
    this.o.adjust?.(`${this.o.commonDir}/refs`, true);
  }

  // ---- reading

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
    return parseRef(name, bin(data), this.o.algo);
  }

  read(name: BStr): RawRef | null {
    const loose = this.readLoose(name);
    if (loose) return loose;
    const at = locateRef(name);
    if (at.kind !== "shared") return null;
    const p = this.packed.load();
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
    const { list } = this.packed.load();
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

  begin(o: SessionOptions): RefSession {
    if (!o.logOnly) this.o.checkSettings();
    const locks = new Map<BStr, Held>();
    let packing: PackedEdit | null = null;
    let changes: readonly RefChange[] = [];
    let dropped: (() => BStr) | null = null;
    let announced = false;
    /** Whether the file of a ref has to change for this. */
    const fresh = (c: RefChange): boolean =>
      c.value !== undefined && !(c.value?.oid && (locks.get(c.name)!.value?.oid === c.value.oid || (o.initial && c.name.startsWith("refs/"))));
    const unlock = (name: BStr): void => {
      const h = locks.get(name);
      if (!h) return;
      h.lock.rollback();
      if (h.madeDirs) this.prune(name);
      locks.delete(name);
    };
    const release = (): void => {
      for (const name of locks.keys()) unlock(name);
      packing?.rollback();
    };
    return {
      lock: (name, needed) => {
        const h = this.lockRef(name, needed, o.blocker);
        locks.set(name, h);
        // Processes may only have so many files open.
        if (locks.size > 16) h.lock.closeFile();
        if (o.logOnly) return null;
        return (h.value = this.readLocked(name, needed, o.blocker));
      },
      unlock,
      prepare: (list) => {
        changes = list;
        for (const c of list) if (c.value && fresh(c)) this.fillLock(c.name, c.value, locks.get(c.name)!.lock);
        const shared = list.filter((c) => c.value === null && locateRef(c.name).kind === "shared");
        const drop = shared.filter((c) => this.packed.has(c.name));
        // Removing packed refs counts as a transaction of its own for the hook.
        const zero = this.o.algo.nullOid;
        const lines = (): BStr => shared.map((c) => `${zero} ${zero} ${c.name}\n`).join("");
        if (drop.length) {
          dropped = lines;
          askHook(this.o.hook, "preparing", lines);
        } else if (shared.length) this.o.hook?.("aborted", lines);
        const direct = o.initial ? list.filter((c) => c.value?.oid && c.name.startsWith("refs/")) : [];
        // Holding the lock keeps others from packing a ref just as it goes away.
        if (shared.length || direct.length) packing = this.packed.edit();
        if (!drop.length && !direct.length) return;
        const gone = new Set(drop.map((c) => locateRef(c.name).name));
        const add = new Map(direct.map((c) => [c.name, c.value!.oid!]));
        const next = this.packed.load().list.filter((e) => !gone.has(e.name) && !add.has(e.name));
        for (const [name, oid] of add) next.push({ name, oid, peeled: this.o.peel(oid) });
        packing!.write(next);
        if (dropped) {
          askHook(this.o.hook, "prepared", dropped);
          announced = true;
        }
      },
      commit: () => {
        try {
          for (const c of changes) if (c.log && c.value !== null) this.addLog(c);
          // The first refs of a repository go straight to the packed ones, which again is a transaction of its own.
          const first = o.initial ? changes.filter((c) => c.value?.oid && c.name.startsWith("refs/")) : [];
          if (first.length) {
            const lines = (): BStr => first.map((c) => `${this.o.algo.nullOid} ${c.value!.oid!} ${c.name}\n`).join("");
            askHook(this.o.hook, "preparing", lines);
            askHook(this.o.hook, "prepared", lines);
          }
          packing?.commit();
          if (dropped) this.o.hook?.("committed", dropped);
          for (const c of changes) {
            if (!fresh(c) || c.value === undefined) continue;
            const h = locks.get(c.name)!;
            if (c.value === null) {
              if (!c.keepLog) this.dropLog(c.name);
              this.removeLoose(this.path(c.name));
              h.madeDirs = true;
            } else {
              this.writeLoose(c.name, c.value, h.lock);
              h.madeDirs = false;
            }
          }
        } finally {
          release();
        }
      },
      abort: () => {
        release();
        if (announced) this.o.hook?.("aborted", dropped!);
      },
    };
  }

  /** Put the new value into the lock file, so that a full disk is noticed before any ref changes. */
  private fillLock(name: BStr, value: RawRef, lock: LockFile): void {
    try {
      lock.write(value.symref !== undefined ? `ref: ${value.symref}\n` : `${value.oid}\n`);
      if (this.o.fsync) lock.sync();
      lock.closeFile();
    } catch (e) {
      if (!isErrno(e)) throw e;
      throw new StorageError("FATAL", `cannot update ref '${name}': couldn't write '${lock.lockPath}'`, { cause: e });
    }
  }

  private writeLoose(name: BStr, value: RawRef, lock: LockFile): void {
    const path = this.path(name);
    if (value.symref !== undefined && this.o.symlinks?.()) {
      removeFile(this.fs, path);
      try {
        this.fs.symlink(value.symref, path);
        this.warnSymlinks();
        return;
      } catch {
        // fall back to a plain file
      }
    }
    try {
      lock.commit();
    } catch (e) {
      if (!isErrno(e, "EISDIR", "ENOTEMPTY", "EEXIST")) throw e;
      removeEmptyDirs(this.fs, path);
      lock.commit();
    }
    this.o.adjust?.(path, false);
  }

  private warnSymlinks(): void {
    if (this.warned) return;
    this.warned = true;
    this.o.ctx.warning("'core.preferSymlinkRefs=true' is nominated for removal.");
    this.o.ctx.err(SYMLINK_ADVICE);
  }

  private removeLoose(path: BStr): void {
    try {
      removeFile(this.fs, path);
    } catch (e) {
      // Refs that only exist packed may have a directory of the same name.
      if (!isErrno(e, "EISDIR", "EPERM") || !isDirectory(this.fs, path)) throw e;
    }
  }

  private lockRef(name: BStr, needed: boolean, blocker: SessionOptions["blocker"]): Held {
    const path = this.path(name);
    let madeDirs = false;
    for (let attempt = 0; ; attempt++) {
      try {
        return { lock: LockFile.take(this.o.ctx, path, { timeoutMs: this.o.lockTimeout() }), madeDirs, value: null };
      } catch (e) {
        const cause = (e as GitError).cause;
        if (isErrno(cause, "ENOENT") && attempt < 3) {
          try {
            mkdirs(this.fs, dirname(path), (d) => {
              madeDirs = true;
              this.o.adjust?.(d, true);
            });
            continue;
          } catch (f) {
            if (!isErrno(f, "ENOTDIR", "EEXIST")) throw f;
          }
        } else if (isErrno(cause, "EEXIST")) {
          throw new RefRejected("reference already exists", (e as Error).message);
        } else if (!isErrno(cause, "ENOTDIR")) throw e;
        if (needed) throw unresolved(name);
        const why = blocker(name);
        throw why === null ? e : new RefRejected("refname conflict", why);
      }
    }
  }

  private readLocked(name: BStr, needed: boolean, blocker: SessionOptions["blocker"]): RawRef | null {
    let raw: RawRef | null;
    try {
      raw = this.read(name);
    } catch (e) {
      if (e instanceof GitError) throw new GitError(e.code, `unable to resolve reference '${name}': reference broken`);
      throw e;
    }
    const path = this.path(name);
    if (raw !== null || !isDirectory(this.fs, path)) return raw;
    removeEmptyDirs(this.fs, path);
    if (!isDirectory(this.fs, path)) return null;
    if (needed) throw unresolved(name);
    throw new RefRejected("refname conflict", blocker(name) ?? `there is a non-empty directory '${this.o.show(path)}' blocking reference '${name}'`);
  }

  private prune(name: BStr): void {
    const b = this.base(name);
    if (!b.name.startsWith("refs/")) return;
    const keep = b.name.split("/").slice(0, 2).join("/");
    removeEmptyParents(this.fs, `${b.dir}/${b.name}`, `${b.dir}/${keep}`);
  }

  /** Loose refs that packing would move. */
  private packable(o: PackRefsOptions): { name: BStr; oid: Oid }[] {
    const loose = new Map<BStr, RefRecord>();
    this.walk(this.o.commonDir, "refs/", "refs/", loose);
    const match = (pats: BStr[] | undefined, n: BStr): boolean => !!pats?.some((p) => wildmatch(p, n));
    const out: { name: BStr; oid: Oid }[] = [];
    for (const r of loose.values()) {
      if (r.broken || r.symref !== undefined || !r.oid || !isValidRefName(r.name) || locateRef(r.name).kind !== "shared") continue;
      if (match(o.exclude, r.name)) continue;
      if (o.all || this.packed.has(r.name) || (o.include?.length ? match(o.include, r.name) : r.name.startsWith("refs/tags/"))) out.push({ name: r.name, oid: r.oid });
    }
    return out;
  }

  /** The bigger the packed file, the more loose refs it takes to rewrite it. */
  needsPacking(o: PackRefsOptions): boolean {
    const size = this.fs.stat(this.packed.path)?.size ?? 0;
    const limit = Math.max(16, 5 * Math.floor(Math.log2(Math.max(1, size / 100))));
    return this.packable(o).length >= limit;
  }

  pack(o: PackRefsOptions): void {
    this.o.checkSettings();
    const packing = this.packed.edit();
    const { hook } = this.o;
    const zero = this.o.algo.nullOid;
    let moved: { name: BStr; oid: Oid }[];
    try {
      moved = this.packable(o).sort((a, b) => cmp(a.name, b.name)).filter((r) => this.o.exists(r));
      const merged = new Map(this.packed.load().list.map((e) => [e.name, e]));
      for (const r of moved) merged.set(r.name, { ...r, peeled: this.o.peel(r.oid) });
      const lines = (): BStr => moved.map((r) => `${zero} ${r.oid} ${r.name}\n`).join("");
      askHook(hook, "preparing", lines);
      askHook(hook, "prepared", lines);
      try {
        packing.write([...merged.values()]);
      } catch (e) {
        throw e instanceof GitError ? new GitError(e.code, `unable to write new packed-refs: ${e.message}`, { cause: e }) : e;
      }
      packing.commit();
      hook?.("committed", lines);
    } finally {
      packing.rollback();
    }
    if (o.prune !== false) for (const r of moved.reverse()) this.pruneLoose(r.name, r.oid);
  }

  /** Remove the loose copy of a packed ref unless it changed meanwhile. */
  private pruneLoose(name: BStr, oid: Oid): void {
    const path = this.path(name);
    let l: LockFile;
    try {
      l = LockFile.take(this.o.ctx, path);
    } catch {
      return;
    }
    const lines = (): BStr => `${oid} ${this.o.algo.nullOid} ${name}\n`;
    try {
      askHook(this.o.hook, "preparing", lines);
      askHook(this.o.hook, "prepared", lines);
      const now = readText(this.fs, path);
      if (now !== null && trimEndBytes(now) === oid) removeFile(this.fs, path);
    } finally {
      l.rollback();
    }
    this.o.hook?.("committed", lines);
    this.prune(name);
  }

  // ---- reflogs

  hasReflog(name: BStr): boolean {
    const s = this.fs.stat(this.logPath(name));
    return s !== null && (s.mode & 0o170000) === 0o100000;
  }

  pinned(name: BStr): string | null {
    const mode = this.fs.lstat(this.logPath(name))?.mode ?? 0;
    return (mode & 0o170000) === 0o120000 ? `reflog for ${name} is a symlink` : null;
  }

  readReflog(name: BStr): ReflogEntry[] {
    const path = this.logPath(name);
    const data = readOrNull(this.fs, path);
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
        if (isDirectory(this.fs, path)) throw conflict(`cannot update the ref '${c.name}': there are still logs under '${this.o.show(path)}'`);
      }
      try {
        mkdirs(this.fs, dirname(path), (d) => this.o.adjust?.(d, true));
      } catch (e) {
        if (!isErrno(e, "ENOTDIR", "EEXIST")) throw e;
        const dangling = this.above(path) === "nothing";
        throw conflict(`cannot update the ref '${c.name}': unable to ${dangling ? "create directory for" : "append to"} '${this.o.show(path)}': ${dangling ? "No such file or directory" : "Not a directory"}`);
      }
    }
    try {
      appendText(this.fs, path, line);
    } catch (e) {
      throw conflict(`cannot update the ref '${c.name}': unable to append to '${this.o.show(path)}': ${strerror(e)}`);
    }
    this.o.adjust?.(path, false);
  }

  /** What the nearest thing above a path is; "nothing" stands for a symbolic link to nowhere. */
  private above(path: BStr): "directory" | "file" | "nothing" {
    let dir = dirname(path);
    while (!this.fs.lstat(dir) && dir !== dirname(dir)) dir = dirname(dir);
    return isDirectory(this.fs, dir) ? "directory" : this.fs.stat(dir) ? "file" : "nothing";
  }

  private dropLog(name: BStr): void {
    const b = this.base(name);
    const path = this.logPath(name);
    const st = this.fs.lstat(path);
    if (!st) {
      if (this.above(path) === "file") this.o.ctx.warning(`unable to unlink '${this.o.show(path)}': Not a directory`);
      return;
    }
    if ((st.mode & 0o170000) === 0o040000) return;
    removeFile(this.fs, path);
    const keep = b.name.split("/").slice(0, 2).join("/");
    if (b.name.startsWith("refs/")) removeEmptyParents(this.fs, path, `${b.dir}/logs/${keep}`);
  }

  /** Replace a whole log. */
  private writeLog(name: BStr, entries: ReflogEntry[], tab = true): void {
    const path = this.logPath(name);
    if (isDirectory(this.fs, path)) removeEmptyDirs(this.fs, path);
    mkdirs(this.fs, dirname(path), (d) => this.o.adjust?.(d, true));
    const lock = LockFile.take(this.o.ctx, path, { shown: this.o.show(path) });
    lock.write(entries.map((e) => formatReflogLine(e, tab)).join(""));
    lock.commit();
    this.o.adjust?.(path, false);
  }

  editReflog(name: BStr, edit: ReflogEdit): void {
    const held = this.begin({ blocker: () => null, logOnly: true });
    try {
      held.lock(name, false);
      const next = edit(this.readReflog(name));
      if (next) {
        if (next.entries === null) this.dropLog(name);
        else this.writeLog(name, next.entries, !next.asIs);
        held.prepare(next.value === undefined ? [] : [{ name, value: { oid: next.value } }]);
        held.commit();
      }
    } finally {
      held.abort();
    }
  }

  fill(refs: readonly RefRecord[], logs: Iterable<readonly [BStr, ReflogEntry[]]>): void {
    const packed: PackedRef[] = [];
    const session = this.begin({ blocker: () => null });
    try {
      const loose: RefChange[] = [];
      for (const r of refs) {
        if (r.symref === undefined && r.name.startsWith("refs/")) {
          packed.push({ name: r.name, oid: r.oid!, peeled: r.peeled === undefined ? this.o.peel(r.oid!) : r.peeled });
          continue;
        }
        session.lock(r.name, false);
        loose.push({ name: r.name, value: r.symref !== undefined ? { symref: r.symref } : { oid: r.oid! } });
      }
      session.prepare(loose);
      session.commit();
    } finally {
      session.abort();
    }
    if (packed.length) {
      const packing = this.packed.edit();
      try {
        packing.write(packed);
        packing.commit();
      } finally {
        packing.rollback();
      }
    }
    for (const [name, entries] of logs) this.writeLog(name, entries, false);
  }

  destroy(): void {
    const { commonDir } = this.o;
    for (const r of this.listRoot()) if (!isPseudoRef(r.name)) removeFile(this.fs, this.path(r.name));
    removeFile(this.fs, this.packed.path);
    for (const d of ["refs", "logs"]) removeTree(this.fs, `${commonDir}/${d}`);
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
