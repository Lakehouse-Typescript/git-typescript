import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { cmp, type BStr } from "../util/bytes.js";
import { fatal, GitError, isErrno } from "../util/errors.js";
import { removeFile, removeTree } from "../util/fsutil.js";
import { StorageError, type PackRefsOptions, type RawRef, type RefBackend, type RefChange, type ReflogEdit, type ReflogEntry, type RefRecord, type RefSession } from "./backend.js";
import type { FilesBackendOptions } from "./files.js";
import { isPerWorktree, isRootRef, locateRef } from "./names.js";
import { isTableName, merged, Stack, type StackSettings } from "./reftable/stack.js";
import { emptyLog, isMarker, logKey, type StoredLog, type StoredRef } from "./reftable/table.js";
import type { Verifier } from "./verify.js";

const MAX_BLOCK_SIZE = 0xffffff;
const MAX_RESTART_INTERVAL = 0xffff;
const MAX_FACTOR = 255;

function readSettings(repo: Repository): StackSettings {
  const { config } = repo;
  const size = (key: BStr, max: number, complaint: string): number => {
    const v = config.size(`reftable.${key}`) ?? 0;
    if (v > max) throw fatal(complaint, "CONFIG_INVALID");
    return v;
  };
  const blockSize = size("blocksize", MAX_BLOCK_SIZE, "reftable block size cannot exceed 16MB");
  const restartInterval = size("restartinterval", MAX_RESTART_INTERVAL, `reftable block size cannot exceed ${MAX_RESTART_INTERVAL}`);
  const indexObjects = config.bool("reftable.indexobjects", true);
  const factor = size("geometricfactor", MAX_FACTOR, `reftable geometric factor cannot exceed ${MAX_FACTOR}`);
  const lockTimeout = config.int("reftable.locktimeout", 100);
  if (lockTimeout < -1) throw fatal("reftable lock timeout does not support negative values other than -1", "CONFIG_INVALID");
  return { blockSize: blockSize || 4096, restartInterval: restartInterval || 16, indexObjects, factor: factor || 2, lockTimeout };
}

/** Words for a stack that cannot be changed. */
function unusable(e: unknown): unknown {
  if (!(e instanceof StorageError)) return e;
  if (e.code === "LOCKED") return new StorageError(e.code, "cannot lock references", { cause: e });
  return new StorageError(e.code, `reftable: transaction prepare: ${e.message}`, { cause: e });
}
function failed(e: unknown): unknown {
  if (isErrno(e)) return new StorageError("FATAL", "reftable: transaction failure: I/O error", { cause: e });
  return e instanceof GitError ? new StorageError(e.code, `reftable: transaction failure: ${e.message}`, { cause: e }) : e;
}

export function openReftable(o: FilesBackendOptions, repo: Repository): RefBackend {
  return new ReftableBackend(o, () => readSettings(repo), () => repo.fsyncs("reference"));
}

class ReftableBackend implements RefBackend {
  readonly format = "reftable";
  private readonly stacks = new Map<BStr, Stack>();
  constructor(
    private readonly o: FilesBackendOptions,
    private readonly settings: () => StackSettings,
    private readonly fsync: () => boolean,
  ) {}

  private stack(dir: BStr): Stack {
    let s = this.stacks.get(dir);
    if (!s) {
      const { ctx, algo, adjust } = this.o;
      s = new Stack({ ctx, dir: `${dir}/reftable`, algo, settings: this.settings, fsync: this.fsync, ...(adjust ? { adjust } : {}) });
      this.stacks.set(dir, s);
    }
    return s;
  }
  private get shared(): Stack {
    return this.stack(this.o.commonDir);
  }
  /** Refs of the work tree we are in. */
  private get own(): Stack {
    return this.stack(this.o.gitDir);
  }

  private home(name: BStr): { stack: Stack; name: BStr } {
    const at = locateRef(name);
    switch (at.kind) {
      case "current": return { stack: this.own, name: at.name };
      case "other": return { stack: this.stack(`${this.o.commonDir}/worktrees/${at.worktree}`), name: at.name };
      default: return { stack: this.shared, name: at.name };
    }
  }

  init(): void {
    this.shared.create();
  }
  destroy(): void {
    const { fs } = this.o.ctx;
    for (const d of ["reftable", "refs"]) removeTree(fs, `${this.o.commonDir}/${d}`);
    removeFile(fs, `${this.o.commonDir}/HEAD`);
  }

  // ---- reading

  read(name: BStr): RawRef | null {
    const at = this.home(name);
    return find(at.stack, at.name);
  }

  private records(stack: Stack, prefix: BStr, until?: BStr): RefRecord[] {
    const out: RefRecord[] = [];
    for (const r of merged(stack.load(), (t) => t.refs(prefix))) {
      if (until === undefined ? !r.key.startsWith(prefix) : r.key >= until) break;
      if (r.kind === 0) continue;
      const { name, value, peeled } = r.table.ref(r);
      const rec: RefRecord = value!.symref !== undefined ? { name, oid: null, symref: value!.symref } : { name, oid: value!.oid! };
      // A tag may be stored without its target, as git does when it converts a repository.
      if (peeled) rec.peeled = peeled;
      out.push(rec);
    }
    return out;
  }

  list(prefix: BStr): RefRecord[] {
    if (prefix === "") prefix = "refs/";
    const out = this.records(this.shared, prefix);
    if (this.o.gitDir === this.o.commonDir) return out;
    const all = out.filter((r) => !isPerWorktree(r.name));
    const own = this.records(this.own, prefix).filter((r) => isPerWorktree(r.name));
    return own.length ? [...all, ...own].sort((a, b) => cmp(a.name, b.name)) : all;
  }

  listRoot(): RefRecord[] {
    return this.records(this.own, "", "refs/").filter((r) => isRootRef(r.name));
  }

  // ---- writing

  begin(): RefSession {
    this.o.checkSettings();
    const stacks = new Map<Stack, { edit: Edit; data?: Uint8Array | null }>();
    const values = new Map<BStr, RawRef | null>();
    const take = (name: BStr): { edit: Edit; name: BStr } => {
      const at = this.home(name);
      let s = stacks.get(at.stack);
      if (!s) {
        try {
          at.stack.acquire();
        } catch (e) {
          throw unusable(e);
        }
        stacks.set(at.stack, (s = { edit: new Edit(at.stack) }));
      }
      return { edit: s.edit, name: at.name };
    };
    const release = (): void => {
      for (const s of stacks.keys()) s.release();
      stacks.clear();
    };
    return {
      lock: (name) => {
        const { edit, name: stored } = take(name);
        const v = find(edit.stack, stored);
        values.set(name, v);
        return v;
      },
      prepare: (changes) => {
        for (const c of changes) {
          const { edit, name } = take(c.name);
          const had = values.get(c.name) ?? null;
          if (c.value === null) {
            if (had === null) continue;
            edit.ref(name, null);
            // The log of a symbolic ref stays, and says what happened.
            if (had.symref !== undefined) {
              if (c.log && this.logs(c, edit, name)) edit.log(name, c.log);
            } else if (!c.keepLog) {
              for (const l of entries(edit.stack, name)) edit.dropLog(l);
            }
            continue;
          }
          if (c.value && !(c.value.oid !== undefined && c.value.oid === had?.oid)) edit.ref(name, c.value, this.peel(c.value));
          if (c.log && this.logs(c, edit, name)) edit.log(name, c.log);
        }
        try {
          for (const s of stacks.values()) s.data = s.edit.finish();
        } catch (e) {
          throw failed(e);
        }
      },
      commit: () => {
        const changed: Stack[] = [];
        try {
          for (const [stack, { edit, data }] of stacks) {
            if (!data) continue;
            stack.append(data, edit.min, edit.max);
            changed.push(stack);
          }
        } catch (e) {
          throw failed(e);
        } finally {
          release();
        }
        this.tidy(changed);
      },
      abort: release,
    };
  }

  private logs(c: RefChange, edit: Edit, name: BStr): boolean {
    return !!c.forceLog || this.o.shouldLog(c.name) || hasLog(edit.stack, name);
  }

  private peel(v: RawRef): Oid | null {
    return v.oid === undefined ? null : this.o.peel(v.oid);
  }

  private tidy(stacks: Iterable<Stack>): void {
    if (!this.o.ctx.envBool("GIT_TEST_REFTABLE_AUTOCOMPACTION", true)) return;
    for (const s of stacks) s.autoCompact();
  }

  /** Make one table of what `fill` adds. */
  private change(stack: Stack, fill: (e: Edit) => void): void {
    try {
      stack.acquire();
    } catch (e) {
      throw unusable(e);
    }
    try {
      const edit = new Edit(stack);
      fill(edit);
      const data = edit.finish();
      if (!data) return;
      stack.append(data, edit.min, edit.max);
    } catch (e) {
      throw e instanceof StorageError || isErrno(e) ? failed(e) : e;
    } finally {
      stack.release();
    }
    this.tidy([stack]);
  }

  move(from: BStr, to: BStr, oid: Oid, entry: ReflogEntry, copy: boolean): void {
    if (from === to) return;
    const { nullOid } = this.o.algo;
    const [a, b] = [this.home(from), this.home(to)];
    this.change(b.stack, (e) => {
      const first = e.min;
      const last = copy ? first : first + 1;
      const old = entries(a.stack, a.name);
      if (!copy) {
        e.ref(a.name, null);
        for (const l of old) e.dropLog(l);
        e.log(b.name, { ...entry, old: oid, new: nullOid }, first);
        if (find(this.own, "HEAD")?.symref === from) e.log("HEAD", { ...entry, old: oid, new: nullOid }, first);
      }
      e.ref(b.name, { oid }, this.o.peel(oid), last);
      e.log(b.name, { ...entry, old: nullOid, new: oid }, last);
      for (const l of old) if (l.entry && !isMarker(l.entry)) e.log(b.name, l.entry, l.index);
    });
  }

  fill(refs: readonly RefRecord[], logs: Iterable<readonly [BStr, ReflogEntry[]]>): void {
    this.change(this.shared, (e) => {
      for (const r of refs) {
        const value: RawRef = r.symref !== undefined ? { symref: r.symref } : { oid: r.oid! };
        e.ref(r.name, value, r.peeled === undefined ? this.peel(value) : r.peeled);
      }
      let at = e.min;
      for (const [name, list] of logs) for (const l of list) e.log(name, l, at++);
    });
  }

  pack(o: PackRefsOptions): void {
    this.settings();
    try {
      if (o.auto) this.own.autoCompact();
      else this.own.compactAll();
    } catch (e) {
      throw e instanceof StorageError ? new StorageError(e.code, `unable to compact stack: ${e.message}`, { cause: e }) : e;
    }
  }
  needsPacking(): boolean {
    return this.own.needsCompaction;
  }

  // ---- reflogs

  hasReflog(name: BStr): boolean {
    const at = this.home(name);
    return hasLog(at.stack, at.name);
  }

  readReflog(name: BStr): ReflogEntry[] {
    const at = this.home(name);
    const out: ReflogEntry[] = [];
    for (const { index, entry } of entries(at.stack, at.name)) if (!isMarker(entry!)) out.push({ ...entry!, at: index });
    return out.reverse();
  }

  editReflog(name: BStr, edit: ReflogEdit): void {
    const at = this.home(name);
    this.change(at.stack, (e) => {
      const old = entries(at.stack, at.name);
      const next = edit(old.filter((l) => !isMarker(l.entry!)).map((l) => ({ ...l.entry!, at: l.index })).reverse());
      if (!next) return;
      const kept = new Set<number>();
      for (const l of next.entries ?? []) {
        const index = l.at ?? e.min + kept.size;
        kept.add(index);
        e.log(at.name, l, index);
      }
      if (next.entries && !kept.size) e.log(at.name, emptyLog(this.o.algo));
      for (const l of old) if (!kept.has(l.index) && (!next.entries || !isMarker(l.entry!))) e.dropLog(l);
      if (next.value !== undefined) e.ref(at.name, { oid: next.value }, this.o.peel(next.value));
    });
  }

  listReflogs(): BStr[] {
    const names = (stack: Stack): BStr[] => {
      const out: BStr[] = [];
      for (const r of merged(stack.load(), (t) => t.logs(""))) {
        const name = r.key.slice(0, -9);
        if (r.kind !== 0 && name !== out[out.length - 1]) out.push(name);
      }
      return out;
    };
    const all = names(this.shared);
    if (this.o.gitDir === this.o.commonDir) return all;
    return [...all.filter((n) => !isPerWorktree(n)), ...names(this.own).filter(isPerWorktree)].sort(cmp);
  }

  verify(worktree: BStr | null, v: Verifier): void {
    const stack = worktree === null ? this.shared : this.stack(`${this.o.commonDir}/worktrees/${worktree}`);
    let refs: RefRecord[];
    try {
      refs = this.records(stack, "", "\xff");
    } catch (e) {
      if (!(e instanceof StorageError)) throw e;
      v.fail(worktree === null ? "reftable stack is broken" : `reftable stack for worktree '${worktree}' is broken`);
      return;
    }
    for (const { name } of stack.load()) {
      v.note(`Checking table: ${name}`);
      if (!isTableName(name)) v.report(name, "badReftableTableName", "invalid reftable table name");
    }
    const prefix = worktree === null ? "" : `worktrees/${worktree}/`;
    for (const r of refs) if (r.symref !== undefined) v.target(prefix + r.name, r.symref);
  }
}

/** The changes to one stack that make a table together. */
class Edit {
  readonly min: number;
  max: number;
  private readonly refs: StoredRef[] = [];
  private readonly logs: { key: BStr; log: StoredLog }[] = [];
  constructor(readonly stack: Stack) {
    this.min = this.max = stack.nextIndex;
  }

  private note(index: number): void {
    if (index > this.max) this.max = index;
  }
  ref(name: BStr, value: RawRef | null, peeled: Oid | null = null, index = this.min): void {
    this.note(index);
    this.refs.push(value?.oid !== undefined ? { name, index, value, peeled } : { name, index, value });
  }
  log(name: BStr, entry: ReflogEntry | null, index = this.min): void {
    this.note(index);
    this.logs.push({ key: logKey(name, index), log: { name, index, entry } });
  }
  dropLog(l: StoredLog): void {
    this.log(l.name, null, l.index);
  }

  /** null when nothing changes. */
  finish(): Uint8Array | null {
    if (!this.refs.length && !this.logs.length) return null;
    const w = this.stack.writer(this.min, this.max);
    for (const r of this.refs.sort((a, b) => cmp(a.name, b.name))) w.ref(r);
    for (const l of this.logs.sort((a, b) => cmp(a.key, b.key))) w.log(l.log);
    return w.finish();
  }
}

function find(stack: Stack, name: BStr): RawRef | null {
  const tables = stack.load();
  for (let i = tables.length - 1; i >= 0; i--) {
    const r = tables[i]!.refs(name);
    if (r.next() && r.key === name) return r.table.ref(r).value;
  }
  return null;
}

/** The entries of a log with the newest first. */
function* eachEntry(stack: Stack, name: BStr): Generator<StoredLog> {
  const prefix = name + "\0";
  for (const r of merged(stack.load(), (t) => t.logs(prefix))) {
    if (!r.key.startsWith(prefix)) return;
    if (r.kind !== 0) yield r.table.log(r);
  }
}
const entries = (stack: Stack, name: BStr): StoredLog[] => [...eachEntry(stack, name)];
const hasLog = (stack: Stack, name: BStr): boolean => !eachEntry(stack, name).next().done;
