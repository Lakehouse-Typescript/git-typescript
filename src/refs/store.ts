import type { HashAlgo, ObjectType, Oid } from "../objects/hash.js";
import { isNullOid } from "../objects/hash.js";
import type { BStr } from "../util/bytes.js";
import { GitError } from "../util/errors.js";
import { parseRef, RefRejected, StorageError, type PackRefsOptions, type RawRef, type RefBackend, type RefChange, type ReflogEdit, type RefHook, type RefRecord, type ReflogEntry } from "./backend.js";
import { isPseudoRef, isSafeRefName, isValidRefName, locateRef, type RefHome } from "./names.js";
import { NameRoom } from "./room.js";
import { RefTransaction, type UpdateOptions } from "./transaction.js";

export interface ResolvedRef {
  /** Name at the end of the symref chain. */
  name: BStr;
  /** null when the final ref does not exist yet (an unborn branch). */
  oid: Oid | null;
  /** Every symbolic ref on the way, starting with the one asked for. */
  chain: BStr[];
}

export interface RefStoreOptions {
  algo: HashAlgo;
  /** Who and when for reflog entries. */
  identity: () => { who: BStr; time: number; tz: number };
  /** Text of FETCH_HEAD or MERGE_HEAD, which are files whatever the storage; null when there is none. */
  pseudoRef?: (at: RefHome) => BStr | null;
  /** Type of an object, null when it does not exist. */
  typeOf?: (oid: Oid) => ObjectType | null;
  /** Runs the reference-transaction hook; returns false to refuse. */
  hook?: RefHook;
  /** Whether that hook runs anything. */
  hooked?: () => boolean;
  /** Objects are only here on trial, so no ref may point to them yet. */
  quarantined?: boolean;
  /** Takes what goes wrong where that is no reason to stop. */
  complain?: (message: BStr) => void;
}

/** All refs of one worktree, on top of whichever storage the repository uses. */
export class RefStore {
  constructor(
    readonly backend: RefBackend,
    private readonly o: RefStoreOptions,
  ) {}

  readRaw(name: BStr): RawRef | null {
    if (!isValidRefName(name, { onelevel: true }) && !isSafeRefName(name)) return null;
    if (this.o.pseudoRef && name.endsWith("_HEAD")) {
      const at = locateRef(name);
      if (isPseudoRef(at.name)) {
        const text = this.o.pseudoRef(at);
        return text === null ? null : parseRef(name, text, this.o.algo);
      }
    }
    return this.backend.read(name);
  }

  /** Follow symbolic refs. Null when `name` itself does not exist. */
  resolve(name: BStr): ResolvedRef | null {
    const chain: BStr[] = [];
    let cur = name;
    for (let i = 0; i < 6; i++) {
      const raw = this.readRaw(cur);
      if (!raw || (i > 0 && !isValidRefName(cur, { onelevel: true }))) return i === 0 ? null : { name: cur, oid: null, chain };
      if (raw.oid !== undefined) return { name: cur, oid: raw.oid, chain };
      chain.push(cur);
      cur = raw.symref!;
      if (!isValidRefName(cur, { onelevel: true }) && !isSafeRefName(cur)) {
        throw new GitError("REF_INVALID", `invalid symbolic ref target '${cur}'`);
      }
    }
    throw new GitError("REF_INVALID", `too many levels of symbolic refs at '${name}'`);
  }

  /** Object a ref points at, or null when missing or unborn. */
  oid(name: BStr): Oid | null {
    try {
      return this.resolve(name)?.oid ?? null;
    } catch (e) {
      if (e instanceof GitError) return null;
      throw e;
    }
  }

  exists(name: BStr): boolean {
    return this.oid(name) !== null;
  }

  /** Target of a symbolic ref, or null when it is not one. */
  symref(name: BStr): BStr | null {
    return this.readRaw(name)?.symref ?? null;
  }

  /** Whether a ref is symbolic, however broken it may be. */
  isSymbolic(name: BStr): boolean {
    try {
      return this.symref(name) !== null;
    } catch (e) {
      if (e instanceof GitError) return false;
      throw e;
    }
  }

  /** Refs under a prefix with symbolic refs resolved; broken ones are left out unless asked for. */
  list(prefix: BStr = "", opts: { broken?: boolean } = {}): RefRecord[] {
    const out: RefRecord[] = [];
    for (const r of this.backend.list(prefix)) {
      if (r.symref !== undefined) {
        let oid: Oid | null = null;
        try {
          oid = this.resolve(r.name)?.oid ?? null;
        } catch {
          // reported as broken below
        }
        if (oid !== null && !isNullOid(oid) && isValidRefName(r.name)) out.push({ ...r, oid });
        else if (opts.broken) out.push({ ...r, broken: true });
        continue;
      }
      if (r.broken || r.oid === null || isNullOid(r.oid) || !isValidRefName(r.name)) {
        if (opts.broken) out.push({ ...r, broken: true });
        continue;
      }
      out.push(r);
    }
    return out;
  }

  /** Changes made together. With `batch`, updates that cannot be made are set aside instead of stopping the rest. */
  transaction(o: { batch?: boolean } = {}): RefTransaction {
    return new RefTransaction(this, this.o, o.batch);
  }

  /** Set one ref. `old` undefined skips the check, null demands that it is new. */
  update(name: BStr, value: Oid, old?: Oid | null, opts: UpdateOptions = {}): void {
    const t = this.transaction();
    t.update(name, value, old, opts);
    t.commit();
  }
  delete(name: BStr, old?: Oid, opts: UpdateOptions = {}): void {
    const t = this.transaction();
    t.delete(name, old, opts);
    t.commit();
  }
  /** What a note to ourselves such as AUTO_MERGE names. Null too when it cannot be read, as after a crash. */
  note(name: BStr): Oid | null {
    try {
      return this.readRaw(name)?.oid ?? null;
    } catch (e) {
      if (e instanceof GitError) return null;
      throw e;
    }
  }
  /** Let ORIG_HEAD name where HEAD was. That it does not work is no reason to stop. */
  rememberHead(oid: Oid, o: { old?: Oid | null; message?: BStr } = {}): void {
    try {
      this.update("ORIG_HEAD", oid, o.old ?? undefined, { noDeref: true, ...(o.message === undefined ? { skipLog: true } : { message: o.message }) });
    } catch (e) {
      if (!(e instanceof GitError)) throw e;
      this.o.complain?.(`update_ref failed for ref 'ORIG_HEAD': ${e.message}`);
    }
  }
  /** Set or remove such a note: no log, and nothing happens when there is nothing to remove. */
  setNote(name: BStr, value: Oid | null): void {
    const opts = { noDeref: true, skipLog: true };
    if (value !== null) return this.update(name, value, undefined, opts);
    try {
      if (this.o.hooked?.() || this.readRaw(name)) this.delete(name, undefined, opts);
    } catch (e) {
      if (!(e instanceof GitError)) throw e;
      this.o.complain?.(e.message.startsWith("reference broken") ? `cannot lock ref '${name}': unable to resolve reference '${name}': reference broken` : e.message);
    }
  }
  setSymref(name: BStr, target: BStr, opts: { message?: BStr } = {}): void {
    const t = this.transaction();
    t.symref(name, target, undefined, opts);
    t.commit();
  }
  /** Rename or copy a ref together with its reflog, and note that in the new log. */
  move(from: BStr, to: BStr, opts: { message?: BStr; copy?: boolean } = {}): void {
    const verb = opts.copy ? "copying" : "renaming";
    const raw = this.readRaw(from);
    if (raw === null) throw new GitError("REF_NOT_FOUND", `refname ${from} not found`);
    if (raw.symref !== undefined) throw new GitError("REF_INVALID", `refname ${from} is a symbolic ref, ${verb} it is not supported`);
    const { oid } = raw;
    const pinned = this.backend.pinned?.(from) ?? null;
    if (pinned !== null) throw new GitError("REF_INVALID", pinned);
    if (from !== to) {
      const why = new NameRoom(this.backend, [], false, opts.copy ? undefined : from).blocker(to);
      if (why !== null) throw new GitError("REF_CONFLICT", why);
    }
    const message = opts.message ?? "";
    const entry = (old: Oid): ReflogEntry => ({ old, new: oid, ...this.o.identity(), message });
    if (this.backend.move) {
      this.backend.move(from, to, oid, entry(oid), !!opts.copy);
      return;
    }
    const log = this.hasReflog(from) ? this.reflog(from) : null;
    if (!opts.copy) {
      try {
        this.delete(from, oid, { message, noDeref: true });
      } catch (e) {
        if (!(e instanceof GitError) || e.code === "HOOK_REJECTED") throw e;
        throw new GitError(e.code, `${e.message}\nerror: unable to delete old ${from}`, { cause: e });
      }
    }
    const replaces = this.readRaw(to) !== null;
    if (replaces && from !== to) this.delete(to, undefined, { noDeref: true });
    try {
      if (log !== null) this.backend.editReflog(to, () => ({ entries: [...log, entry(oid)] }));
      const changes: RefChange[] = [log === null ? { name: to, value: raw, log: entry(oid) } : { name: to, value: raw }];
      if (replaces && this.symref("HEAD") === to) changes.push({ name: "HEAD", log: entry(oid) });
      this.write(changes);
    } catch (e) {
      if (opts.copy) throw e;
      if (log !== null) {
        this.dropReflog(to);
        this.backend.editReflog(from, () => ({ entries: log }));
      }
      this.write([{ name: from, value: raw }]);
      throw e;
    }
  }

  /** Changes that need no checks and that hooks do not hear of. */
  private write(changes: readonly RefChange[]): void {
    const session = this.backend.begin({ blocker: () => null });
    try {
      for (const c of changes) if (c.value !== undefined) session.lock(c.name, false);
      session.prepare(changes);
      session.commit();
    } finally {
      session.abort();
    }
  }

  /** Add an entry to a log, making the log when there is none. */
  addReflog(name: BStr, entry: { old: Oid; new: Oid; message: BStr }): void {
    const room = new NameRoom(this.backend, [name], false);
    const session = this.backend.begin({ blocker: (n) => room.blocker(n) });
    try {
      let stored: RawRef | null;
      try {
        stored = session.lock(name, false);
      } catch (e) {
        throw e instanceof GitError && !(e instanceof StorageError) ? new GitError(e.code, `cannot lock ref '${name}': ${e.message}`, { cause: e.cause }) : e;
      }
      // In tables any name can have a log.
      const why = stored === null && this.backend.format === "files" ? room.blocker(name) : null;
      if (why !== null) throw new RefRejected("refname conflict", why);
      session.prepare([{ name, log: { ...entry, ...this.o.identity() }, forceLog: true }]);
      session.commit();
    } finally {
      session.abort();
    }
  }
  editReflog(name: BStr, edit: ReflogEdit): void {
    this.backend.editReflog(name, edit);
  }
  dropReflog(name: BStr): void {
    this.backend.editReflog(name, () => ({ entries: null }));
  }

  reflog(name: BStr): ReflogEntry[] {
    return this.backend.readReflog(name);
  }
  hasReflog(name: BStr): boolean {
    return this.backend.hasReflog(name);
  }
  pack(o: PackRefsOptions = {}): void {
    if (!o.auto || this.needsPacking(o)) this.backend.pack(o);
  }
  /** Whether packing is worth it by now. */
  needsPacking(o: PackRefsOptions = {}): boolean {
    return this.backend.needsPacking(o);
  }
}
