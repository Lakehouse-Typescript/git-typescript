import type { HashAlgo, Oid } from "../objects/hash.js";
import { isNullOid } from "../objects/hash.js";
import type { BStr } from "../util/bytes.js";
import { fatal, GitError } from "../util/errors.js";
import { RefError, type PackRefsOptions, type RawRef, type RefBackend, type RefChange, type RefRecord, type ReflogEntry } from "./backend.js";
import { isPseudoSyntax, isSafeRefName, isValidRefName } from "./names.js";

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
  /** What is wrong with storing this object in this ref, or null. */
  unfit?: (name: BStr, oid: Oid) => BStr | null;
  /** Who and when for reflog entries. */
  identity: () => { who: BStr; time: number; tz: number };
  /** Runs the reference-transaction hook; returns false to refuse. */
  hook?: (state: "preparing" | "prepared" | "committed" | "aborted", lines: () => BStr) => boolean;
}

export interface UpdateOptions {
  message?: BStr;
  /** Change the symbolic ref itself rather than what it points at. */
  noDeref?: boolean;
  createReflog?: boolean;
  /** Do not write a reflog entry. */
  skipLog?: boolean;
  /** The new object is known to be there and to be of the right kind. */
  trusted?: boolean;
}

export interface TransactionOptions {
  /** Go on without the refs that cannot be changed and list them in `rejected`. */
  batch?: boolean;
}

interface Update extends UpdateOptions {
  name: BStr;
  new?: RawRef | null;
  old?: RawRef | null;
}

/** All refs of one worktree, on top of whichever storage the repository uses. */
export class RefStore {
  constructor(
    readonly backend: RefBackend,
    private readonly o: RefStoreOptions,
  ) {}

  readRaw(name: BStr): RawRef | null {
    if (!isSafeRefName(name) && !name.startsWith("main-worktree/") && !name.startsWith("worktrees/")) return null;
    return this.backend.read(name);
  }

  /** Follow symbolic refs. Null when `name` itself does not exist. */
  resolve(name: BStr): ResolvedRef | null {
    const chain: BStr[] = [];
    let cur = name;
    for (let i = 0; i < 6; i++) {
      const raw = this.readRaw(cur);
      if (!raw) return i === 0 ? null : { name: cur, oid: null, chain };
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
        if (oid !== null && !isNullOid(oid)) out.push({ ...r, oid });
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

  transaction(opts: TransactionOptions = {}): RefTransaction {
    return new RefTransaction(this, this.o, opts.batch ?? false);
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
  setSymref(name: BStr, target: BStr, opts: { message?: BStr } = {}): void {
    const t = this.transaction();
    t.symref(name, target, undefined, opts);
    t.commit();
  }

  reflog(name: BStr): ReflogEntry[] {
    return this.backend.readReflog(name);
  }
  hasReflog(name: BStr): boolean {
    return this.backend.hasReflog(name);
  }
  pack(o: PackRefsOptions = {}): void {
    this.backend.pack(o);
  }
}

export class RefTransaction {
  private readonly updates: Update[] = [];
  private state: "open" | "prepared" | "closed" = "open";
  private prepared: ReturnType<RefBackend["prepare"]> | null = null;
  private readonly failed: (RefError | undefined)[] = [];
  constructor(
    private readonly refs: RefStore,
    private readonly o: RefStoreOptions,
    private readonly batch: boolean,
  ) {}

  /** Refs left out of a batch, by the names given, in that order. Complete after prepare(). */
  get rejected(): Map<BStr, RefError> {
    const out = new Map<BStr, RefError>();
    this.updates.forEach((u, i) => {
      const e = this.failed[i];
      if (e) out.set(u.name, e);
    });
    return out;
  }

  get size(): number {
    return this.updates.length;
  }

  private name(name: BStr, forDelete: boolean): void {
    const ok = isValidRefName(name) || isPseudoSyntax(name) || (forDelete && isSafeRefName(name));
    if (!ok) throw new GitError("REF_INVALID", `refusing to update ref with bad name '${name}'`);
    if (name === "FETCH_HEAD" || name === "MERGE_HEAD") throw new GitError("REF_INVALID", `refusing to update pseudoref '${name}'`);
  }

  private wrap(old: Oid | null | undefined): RawRef | null | undefined {
    if (old === undefined) return undefined;
    return old === null || isNullOid(old) ? null : { oid: old };
  }

  update(name: BStr, value: Oid, old?: Oid | null, opts: UpdateOptions = {}): this {
    if (isNullOid(value)) return this.delete(name, old ?? undefined, opts);
    this.name(name, false);
    this.updates.push({ ...opts, name, new: { oid: value }, old: this.wrap(old) });
    return this;
  }
  create(name: BStr, value: Oid, opts: UpdateOptions = {}): this {
    return this.update(name, value, null, opts);
  }
  delete(name: BStr, old?: Oid, opts: UpdateOptions = {}): this {
    this.name(name, true);
    this.updates.push({ ...opts, name, new: null, old: this.wrap(old) });
    return this;
  }
  verify(name: BStr, old: Oid | null, opts: UpdateOptions = {}): this {
    this.updates.push({ ...opts, name, old: this.wrap(old) });
    return this;
  }
  /** Point a symbolic ref somewhere. `old` is the expected target, or an object id wrapped as RawRef. */
  symref(name: BStr, target: BStr, old?: RawRef | null, opts: UpdateOptions = {}): this {
    this.name(name, false);
    this.updates.push({ ...opts, noDeref: true, name, new: { symref: target }, old });
    return this;
  }
  symrefDelete(name: BStr, old?: RawRef | null, opts: UpdateOptions = {}): this {
    this.name(name, true);
    this.updates.push({ ...opts, noDeref: true, name, new: null, old });
    return this;
  }
  symrefVerify(name: BStr, old: RawRef | null): this {
    this.updates.push({ noDeref: true, name, old });
    return this;
  }

  private hookLines(): BStr {
    const zero = this.o.algo.nullOid;
    const show = (r: RawRef | null | undefined): BStr => (r ? (r.oid ?? `ref:${r.symref}`) : zero);
    return this.updates.map((u) => `${show(u.old)} ${show(u.new)} ${u.name}\n`).join("");
  }

  /** The stored refs to change, each with the number of the update it comes from. */
  private expand(): Map<RefChange, number> {
    const seen = new Map<BStr, RefChange>();
    const out = new Map<RefChange, number>();
    const id = this.updates.some((u) => u.new) ? this.o.identity() : { who: "", time: 0, tz: 0 };
    const zero = this.o.algo.nullOid;
    const given = new Set<BStr>();
    for (const u of this.updates) {
      if (given.has(u.name)) throw new GitError("REF_CONFLICT", `multiple updates for ref '${u.name}' not allowed`);
      given.add(u.name);
    }
    const head = this.refs.symref("HEAD");
    const logOnly: RefChange[] = [];
    for (const [i, u] of this.updates.entries()) {
      const wrong = u.new?.oid && !u.trusted ? this.o.unfit?.(u.name, u.new.oid) : null;
      if (wrong) {
        this.fail(i, new RefError(wrong, "invalid new value provided"));
        continue;
      }
      let target = u.name;
      const chain: BStr[] = [];
      if (!u.noDeref) {
        let r: ResolvedRef | null = null;
        try {
          r = this.refs.resolve(u.name);
        } catch (e) {
          if (!(e instanceof GitError)) throw e;
        }
        if (r && r.chain.length) {
          chain.push(...r.chain);
          target = r.name;
        }
      }
      const cur = u.new === undefined && u.old === undefined ? null : this.current(target);
      const change: RefChange = { name: target };
      if (target !== u.name) change.via = u.name;
      if (u.new !== undefined) change.value = u.new;
      if (u.old !== undefined) change.expect = u.old;
      if (u.createReflog) change.forceLog = true;
      let entry: ReflogEntry | null = null;
      if (u.new && !u.skipLog) {
        const next = u.new.oid ?? this.refs.oid(u.new.symref!);
        if (next) {
          entry = { old: cur ?? zero, new: next, ...id, message: u.message ?? "" };
          if (u.new.oid !== undefined || u.message !== undefined) change.log = entry;
        }
      }
      // Writing the value that is already there only adds to the log.
      if (u.new?.oid && change.log && cur === u.new.oid && this.refs.readRaw(target)?.oid === u.new.oid && u.message === undefined) {
        delete change.log;
      }
      const twice = seen.get(target) ?? (target !== u.name && given.has(target));
      if (twice) {
        const via = change.via ?? (twice === true ? undefined : twice.via);
        this.fail(i, new RefError(`multiple updates for '${target}' (including one via symref '${via}') are not allowed`, "refname conflict"));
        continue;
      }
      seen.set(target, change);
      out.set(change, i);
      if (entry && change.value) {
        for (const via of chain) logOnly.push({ name: via, logOnly: true, of: change, log: { ...entry, old: cur ?? zero } });
        if (chain.length === 0 && head === target && target !== "HEAD") logOnly.push({ name: "HEAD", logOnly: true, of: change, log: entry });
      } else if (u.new === null && !u.skipLog && head === target && this.refs.hasReflog("HEAD") && cur) {
        const who = this.o.identity();
        logOnly.push({ name: "HEAD", logOnly: true, of: change, log: { old: cur, new: zero, ...who, message: u.message ?? "" } });
      }
    }
    for (const l of logOnly) {
      if (seen.has(l.name)) continue;
      seen.set(l.name, l);
      out.set(l, out.get(l.of!)!);
    }
    return out;
  }

  private fail(update: number, why: RefError): void {
    if (!this.batch) throw why;
    this.failed[update] ??= why;
  }

  private current(name: BStr): Oid | null {
    return this.refs.oid(name);
  }

  prepare(opts: { initial?: boolean } = {}): void {
    if (this.state !== "open") throw fatal("transaction is not open");
    if (this.updates.length === 0) {
      this.state = "prepared";
      return;
    }
    const lines = (): BStr => this.hookLines();
    const refuse = (state: string): GitError => new GitError("HOOK_REJECTED", `in '${state}' phase, update aborted by the reference-transaction hook`);
    if (this.o.hook && !this.o.hook("preparing", lines)) {
      this.abort();
      throw refuse("preparing");
    }
    try {
      const changes = this.expand();
      this.prepared = this.refs.backend.prepare([...changes.keys()], this.batch ? { ...opts, reject: (c, why) => this.fail(changes.get(c)!, why) } : opts);
    } catch (e) {
      this.abort();
      throw e;
    }
    if (this.o.hook && !this.o.hook("prepared", lines)) {
      this.abort();
      throw refuse("prepared");
    }
    this.state = "prepared";
  }

  commit(opts: { initial?: boolean } = {}): void {
    if (this.state === "open") this.prepare(opts);
    if (this.state !== "prepared") throw fatal("transaction is closed");
    this.state = "closed";
    this.prepared?.commit();
    if (this.updates.length) this.o.hook?.("committed", () => this.hookLines());
  }

  abort(): void {
    if (this.state === "closed") return;
    const had = this.updates.length > 0;
    this.state = "closed";
    this.prepared?.abort();
    if (had) this.o.hook?.("aborted", () => this.hookLines());
  }
}
