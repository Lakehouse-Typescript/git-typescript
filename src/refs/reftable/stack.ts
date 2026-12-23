import type { Context } from "../../context.js";
import type { HashAlgo } from "../../objects/hash.js";
import { lines, toHex, type BStr } from "../../util/bytes.js";
import { GitError, isErrno, isMissing } from "../../util/errors.js";
import { exists, mkdirs, readDirOrEmpty, readText, removeFile } from "../../util/fsutil.js";
import { LockFile } from "../../util/lock.js";
import { StorageError } from "../backend.js";
import { fixedSize, Table, TableWriter, type Records, type TableOptions } from "./table.js";

/** The tables of one directory, where newer ones win over older ones. */

export interface StackSettings {
  blockSize: number;
  restartInterval: number;
  indexObjects: boolean;
  /** Each table is to be this many times bigger than the next newer one. */
  factor: number;
  lockTimeout: number;
}

export interface StackOptions {
  ctx: Context;
  dir: BStr;
  algo: HashAlgo;
  settings: () => StackSettings;
  adjust?: (path: BStr, isDirectory: boolean) => void;
  fsync: () => boolean;
}

/** Times to look again when tables go away between reading the list and opening them. */
const RETRIES = 10;

const hex = (n: number, width: number): string => n.toString(16).padStart(width, "0");
export const isTableName = (name: BStr): boolean => /^0x[0-9a-f]{12,16}-0x[0-9a-f]{12,16}-[0-9a-f]{8}\.ref$/i.test(name);

const locked = (e: unknown): boolean => e instanceof GitError && e.code === "LOCKED";
const held = (cause: unknown): StorageError => new StorageError("LOCKED", "data is locked", { cause });

export class Stack {
  private tables: Table[] = [];
  /** State of the list when it was read; null when there is none. */
  private stamp: string | null = null;
  private lock: LockFile | null = null;
  constructor(private readonly o: StackOptions) {}

  private get fs(): Context["fs"] {
    return this.o.ctx.fs;
  }
  private get listPath(): BStr {
    return `${this.o.dir}/tables.list`;
  }

  /** Oldest first. */
  load(): readonly Table[] {
    if (this.lock) return this.tables;
    const st = this.fs.stat(this.listPath);
    if (!st) {
      this.stamp = null;
      return (this.tables = []);
    }
    const stamp = `${st.ino} ${st.size} ${st.mtimeSec} ${st.mtimeNsec} ${st.ctimeSec} ${st.ctimeNsec}`;
    if (stamp !== this.stamp) {
      this.read();
      this.stamp = stamp;
    }
    return this.tables;
  }

  names(): BStr[] {
    return lines(readText(this.fs, this.listPath) ?? "");
  }

  private read(): void {
    const known = new Map(this.tables.map((t) => [t.name, t]));
    let names = this.names();
    for (let i = 0; ; i++) {
      try {
        this.tables = names.map((n) => known.get(n) ?? this.open(n));
        return;
      } catch (e) {
        if (!isErrno(e, "ENOENT")) throw e;
        const now = this.names();
        if (i === RETRIES || now.join() === names.join()) throw new StorageError("REF_INVALID", "file does not exist", { cause: e });
        names = now;
      }
    }
  }
  private open(name: BStr): Table {
    return new Table(name, this.fs.readFile(`${this.o.dir}/${name}`), { algo: this.o.algo, zlib: this.o.ctx.platform.zlib });
  }

  create(): void {
    mkdirs(this.fs, this.o.dir, (d) => this.o.adjust?.(d, true));
    if (exists(this.fs, this.listPath)) return;
    this.fs.writeFile(this.listPath, new Uint8Array(0));
    this.o.adjust?.(this.listPath, false);
  }

  // ---- changing

  get isLocked(): boolean {
    return this.lock !== null;
  }

  /** Keep others from changing the stack. */
  acquire(): void {
    if (this.lock) return;
    const wait = this.o.settings().lockTimeout;
    const take = (): LockFile => LockFile.take(this.o.ctx, this.listPath, { timeoutMs: wait < 0 ? Infinity : wait });
    let lock: LockFile;
    try {
      lock = take();
    } catch (e) {
      if (!locked(e)) throw e;
      const { cause } = e as GitError;
      if (isErrno(cause, "EEXIST")) throw held(e);
      if (!isErrno(cause, "ENOENT")) throw e;
      this.create();
      lock = take();
    }
    try {
      this.load();
    } catch (e) {
      lock.rollback();
      throw e;
    }
    this.lock = lock;
  }
  release(): void {
    this.lock?.rollback();
    this.lock = null;
  }

  /** Number for the next change. */
  get nextIndex(): number {
    const t = this.load();
    return t.length ? t[t.length - 1]!.max + 1 : 1;
  }

  writer(min: number, max: number): TableWriter {
    const { algo, ctx, settings } = this.o;
    const { blockSize, restartInterval, indexObjects } = settings();
    const o: TableOptions = { algo, zlib: ctx.platform.zlib, blockSize, restartInterval, indexObjects };
    return new TableWriter(o, min, max);
  }

  private newName(min: number, max: number): BStr {
    return `0x${hex(min, 12)}-0x${hex(max, 12)}-${toHex(this.o.ctx.platform.randomBytes(4))}.ref`;
  }

  private store(path: BStr, data: Uint8Array): void {
    const fd = this.fs.open(path, "wx", 0o666);
    try {
      this.fs.write(fd, data);
      if (this.o.fsync()) this.o.ctx.sync(fd);
    } finally {
      this.fs.close(fd);
    }
    this.o.adjust?.(path, false);
  }

  /** Put another list in place and give up the lock. */
  private setList(tables: Table[]): void {
    const { lock } = this;
    lock!.write(tables.map((t) => t.name + "\n").join(""));
    if (this.o.fsync()) lock!.sync();
    lock!.commit();
    this.lock = null;
    this.o.adjust?.(this.listPath, false);
    this.tables = tables;
    this.stamp = null;
  }

  /** Add a table while the lock is held, which ends that. */
  append(data: Uint8Array, min: number, max: number): void {
    const name = this.newName(min, max);
    const path = `${this.o.dir}/${name}`;
    this.store(path, data);
    try {
      this.setList([...this.tables, new Table(name, data, { algo: this.o.algo, zlib: this.o.ctx.platform.zlib })]);
    } catch (e) {
      removeFile(this.fs, path);
      throw e;
    }
  }

  // ---- compaction

  /** Tables to merge so that sizes grow by the factor again, from the oldest to the one after the newest. */
  private uneven(tables: readonly Table[]): { start: number; end: number } | null {
    const { factor } = this.o.settings();
    const fixed = fixedSize(this.o.algo);
    const sizes = tables.map((t) => t.size - fixed);
    let i = sizes.length - 1;
    while (i > 0 && sizes[i - 1]! >= sizes[i]! * factor) i--;
    if (i <= 0) return null;
    const end = i + 1;
    let start = i;
    let sum = sizes[i]!;
    for (let j = i - 1; j >= 0; j--) {
      if (sizes[j]! < sum * factor) start = j;
      sum += sizes[j]!;
    }
    return { start, end };
  }

  get needsCompaction(): boolean {
    return this.uneven(this.load()) !== null;
  }

  /** Merge where it is worth it, unless others are busy with the tables. */
  autoCompact(): void {
    if (!this.needsCompaction) return;
    try {
      this.compact("some");
    } catch (e) {
      if (!locked(e)) throw e;
    }
  }

  compactAll(): void {
    this.compact("all");
    this.clean();
  }

  private compact(which: "all" | "some"): void {
    this.acquire();
    const locks: LockFile[] = [];
    try {
      const { tables } = this;
      const range = which === "all" ? { start: 0, end: tables.length } : this.uneven(tables);
      if (!range || range.end - range.start < 2) return;
      let { start } = range;
      for (let i = range.end - 1; i >= start; i--) {
        try {
          locks.push(LockFile.take(this.o.ctx, `${this.o.dir}/${tables[i]!.name}`));
        } catch (e) {
          if (which === "all" || i + 2 >= range.end) throw locked(e) ? held(e) : e;
          start = i + 1;
        }
      }
      this.release();
      this.replace(tables.slice(start, range.end), start === 0);
    } finally {
      this.release();
      for (const l of locks) l.rollback();
    }
  }

  /** Put one table in place of some neighbours, which are locked. */
  private replace(old: readonly Table[], oldest: boolean): void {
    const { min } = old[0]!;
    const { max } = old[old.length - 1]!;
    const data = this.merge(old, min, max, oldest);
    const name = this.newName(min, max);
    const path = `${this.o.dir}/${name}`;
    const draft = `${path}.temp`;
    try {
      if (data) this.store(draft, data);
      this.acquire();
      const at = this.tables.findIndex((t) => t.name === old[0]!.name);
      if (at < 0 || old.some((t, i) => this.tables[at + i]?.name !== t.name)) throw new StorageError("REF_CONFLICT", "file does not exist");
      const next = [...this.tables];
      if (data) {
        this.fs.rename(draft, path);
        next.splice(at, old.length, new Table(name, data, { algo: this.o.algo, zlib: this.o.ctx.platform.zlib }));
      } else {
        next.splice(at, old.length);
      }
      this.setList(next);
    } catch (e) {
      removeFile(this.fs, draft);
      throw e;
    }
    for (const t of old) removeFile(this.fs, `${this.o.dir}/${t.name}`);
  }

  /** Contents of several tables as one; null when nothing is left. Notes of what is gone matter only as long as something older is below. */
  private merge(tables: readonly Table[], min: number, max: number, oldest: boolean): Uint8Array | null {
    const w = this.writer(min, max);
    for (const r of merged(tables, (t) => t.refs(""))) if (r.kind !== 0 || !oldest) w.ref(r.table.ref(r));
    for (const r of merged(tables, (t) => t.logs(""))) if (r.kind !== 0 || !oldest) w.logRecord(r.key, r.kind, r.rawValue);
    return w.empty ? null : w.finish();
  }

  /** Remove tables that were left behind when somebody was interrupted. */
  private clean(): void {
    this.acquire();
    try {
      const used = new Set(this.tables.map((t) => t.name));
      const last = this.nextIndex - 1;
      for (const { name } of readDirOrEmpty(this.fs, this.o.dir)) {
        if (!name.endsWith(".ref") || used.has(name)) continue;
        try {
          if (this.open(name).max <= last) removeFile(this.fs, `${this.o.dir}/${name}`);
        } catch (e) {
          if (!(e instanceof GitError) && !isMissing(e)) throw e;
        }
      }
    } finally {
      this.release();
    }
  }
}

/** Records of all tables in order; of those with the same key only the newest. */
export function* merged(tables: readonly Table[], open: (t: Table) => Records): Generator<Records> {
  const sources = tables.map(open).reverse().filter((r) => r.next());
  while (sources.length > 1) {
    let best = sources[0]!;
    for (const s of sources) if (s.key < best.key) best = s;
    const { key } = best;
    yield best;
    for (let i = sources.length - 1; i >= 0; i--) if (sources[i]!.key === key && !sources[i]!.next()) sources.splice(i, 1);
  }
  const [last] = sources;
  if (!last) return;
  do yield last;
  while (last.next());
}
