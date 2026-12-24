import type { Oid } from "../objects/hash.js";
import { isNullOid } from "../objects/hash.js";
import type { BStr } from "../util/bytes.js";
import { fatal, GitError, isStepError } from "../util/errors.js";
import { askHook, RefRejected, StorageError, type RawRef, type RefChange, type RefSession, type RejectReason } from "./backend.js";
import { isPseudoRef, isSafeRefName, isValidRefName } from "./names.js";
import { NameRoom } from "./room.js";
import type { RefStore, RefStoreOptions } from "./store.js";

export interface UpdateOptions {
  message?: BStr;
  /** Change the symbolic ref itself rather than what it points at. */
  noDeref?: boolean;
  createReflog?: boolean;
  /** Do not write a reflog entry. */
  skipLog?: boolean;
  /** The caller made sure that the object is there and fits. */
  trusted?: boolean;
  /** Deleting leaves the reflog alone. */
  keepLog?: boolean;
}

interface Update extends UpdateOptions {
  name: BStr;
  new?: RawRef | null;
  old?: RawRef | null;
}

/** An update that was set aside. */
export interface Rejection {
  /** The ref that could not be changed, behind any symbolic ones. */
  name: BStr;
  /** The name asked for. */
  given: BStr;
  new?: RawRef | null;
  old?: RawRef | null;
  reason: RejectReason;
  message: BStr;
}

/** One ref on the way of an update: symbolic refs only get a log entry, the last one the value. */
interface Step {
  update: Update;
  name: BStr;
  old?: RawRef | null;
  /** Log entry only. */
  passing: boolean;
  /** Names that lead here. */
  chain: Step[];
  /** Object the ref had. */
  had: Oid | null;
  /** It was symbolic and gets an object of its own. */
  replacesSymref?: boolean;
  sideLog: boolean;
}

export class RefTransaction {
  /** Updates that were refused, in the order they were noticed; only filled for batches. */
  readonly rejections: Rejection[] = [];
  private updates: Update[] = [];
  private readonly names = new Set<BStr>();
  private readonly finalNames = new Map<Update, BStr>();
  /** The first name, in order, that has more than one update. */
  private twice: BStr | null = null;
  private state: "open" | "prepared" | "closed" = "open";
  private session: RefSession | null = null;
  constructor(
    private readonly refs: RefStore,
    private readonly o: RefStoreOptions,
    private readonly batch = false,
  ) {}

  /** The refused updates by the names given. Complete after prepare(). */
  get rejected(): Map<BStr, Rejection> {
    return new Map(this.rejections.map((r) => [r.given, r]));
  }

  get size(): number {
    return this.updates.length;
  }

  private queue(u: Update): this {
    const { name } = u;
    const ok = u.new?.oid ? isValidRefName(name, { onelevel: true }) : isSafeRefName(name);
    if (!ok) throw new GitError("REF_INVALID", `refusing to update ref with bad name '${name}'`);
    if (isPseudoRef(name)) throw new GitError("REF_INVALID", `refusing to update pseudoref '${name}'`);
    const complaint = u.new?.oid && !u.trusted ? this.unfit(name, u.new.oid) : null;
    if (complaint !== null) {
      const e = new RefRejected("invalid new value provided", complaint);
      if (!this.batch) throw e;
      this.reject(u, name, u.old ?? undefined, e);
      return this;
    }
    if (this.names.has(name) && (this.twice === null || name < this.twice)) this.twice = name;
    this.names.add(name);
    this.updates.push(u);
    return this;
  }

  private unfit(name: BStr, oid: Oid): BStr | null {
    if (!this.o.typeOf) return null;
    const type = this.o.typeOf(oid);
    if (type === null) return `trying to write ref '${name}' with nonexistent object ${oid}`;
    if (type !== "commit" && (name === "HEAD" || name.startsWith("refs/heads/"))) return `trying to write non-commit object ${oid} to branch '${name}'`;
    return null;
  }

  private reject(u: Update, name: BStr, old: RawRef | null | undefined, e: RefRejected): void {
    const r: Rejection = { name, given: u.name, reason: e.reason, message: e.message };
    if (u.new !== undefined) r.new = u.new;
    if (old !== undefined) r.old = old;
    this.rejections.push(r);
  }

  private wrap(old: Oid | null | undefined): RawRef | null | undefined {
    if (old === undefined) return undefined;
    return old === null || isNullOid(old) ? null : { oid: old };
  }

  update(name: BStr, value: Oid, old?: Oid | null, opts: UpdateOptions = {}): this {
    return this.queue({ ...opts, name, new: isNullOid(value) ? null : { oid: value }, old: this.wrap(old) });
  }
  create(name: BStr, value: Oid, opts: UpdateOptions = {}): this {
    return this.update(name, value, null, opts);
  }
  delete(name: BStr, old?: Oid, opts: UpdateOptions = {}): this {
    return this.queue({ ...opts, name, new: null, old: this.wrap(old) });
  }
  verify(name: BStr, old: Oid | null, opts: UpdateOptions = {}): this {
    return this.queue({ ...opts, name, old: this.wrap(old) });
  }
  /** Point a symbolic ref somewhere. `old` is the expected target or object. */
  symref(name: BStr, target: BStr, old?: RawRef | null, opts: UpdateOptions = {}): this {
    return this.queue({ noDeref: true, ...opts, name, new: { symref: target }, old });
  }
  symrefDelete(name: BStr, old?: RawRef | null, opts: UpdateOptions = {}): this {
    return this.queue({ ...opts, noDeref: true, name, new: null, old });
  }
  symrefVerify(name: BStr, old: RawRef | null): this {
    return this.queue({ noDeref: true, name, old });
  }

  /** What the hook reads: updates as asked for, or with their final names once those are known. */
  private hookLines(): BStr {
    const zero = this.o.algo.nullOid;
    const show = (r: RawRef | null | undefined): BStr => (r ? (r.oid ?? `ref:${r.symref}`) : zero);
    return this.updates.map((u) => `${show(u.old)} ${show(u.new)} ${this.finalNames.get(u) ?? u.name}\n`).join("");
  }

  /** Lock everything, follow symbolic refs and check expected values. */
  private lockAll(initial: boolean): void {
    const room = new NameRoom(this.refs.backend, this.names, initial);
    const session = (this.session = this.refs.backend.begin({ initial, blocker: (n) => room.blocker(n) }));
    let head: BStr | null | undefined;
    const first = (update: Update, name: BStr, chain: Step[]): Step => ({ update, name, old: update.old, passing: false, chain, had: null, sideLog: false });
    const queue = this.updates.map((u) => first(u, u.name, []));
    const steps: Step[] = [];
    const missing: Step[] = [];
    const refused = new Set<Update>();
    const refuse = (s: Step, e: RefRejected): void => {
      if (!this.batch) throw e;
      this.reject(s.update, s.name, s.old, e);
      refused.add(s.update);
      for (const { name } of [s, ...s.chain]) {
        room.drop(name);
        session.unlock?.(name);
      }
    };
    const lock = (s: Step): void => {
      const { update } = s;
      const prefix = `cannot lock ref '${update.name}': `;
      try {
        const take = (name: BStr, needed: boolean): RawRef | null => {
          try {
            return session.lock(name, needed);
          } catch (e) {
            if (e instanceof StorageError || !isStepError(e)) throw e;
            if (e instanceof RefRejected) throw new RefRejected(e.reason, prefix + e.message);
            throw new GitError(e.code, prefix + e.message, { cause: e.cause });
          }
        };
        const raw = take(s.name, !!s.old);
        if (head === undefined) head = this.refs.symref("HEAD");
        if (s.name === head && !s.chain.some((c) => c.name === "HEAD")) {
          if (room.has("HEAD")) throw new RefRejected("refname conflict", `multiple updates for 'HEAD' (including one via its referent '${s.name}') are not allowed`);
          s.sideLog = true;
        }
        if (raw === null) {
          if (s.old) throw new RefRejected("reference does not exist", `${prefix}unable to resolve reference '${s.name}'`);
          missing.push(s);
        } else if (raw.symref !== undefined && !update.noDeref) {
          const target = raw.symref;
          if (room.has(target)) throw new RefRejected("refname conflict", `multiple updates for '${target}' (including one via symref '${s.name}') are not allowed`);
          room.add(target);
          s.passing = true;
          steps.push(s);
          queue.push(first(update, target, [...s.chain, s]));
          return;
        } else {
          this.check(s, raw, prefix);
        }
        // The branch of HEAD changes HEAD's log as well.
        if (s.sideLog) take("HEAD", false);
        this.finalNames.set(update, s.name);
        steps.push(s);
      } catch (e) {
        if (!(e instanceof RefRejected)) throw e;
        refuse(s, e);
      }
    };
    // What symbolic refs lead to comes after everything that was asked for.
    for (const s of queue) lock(s);
    for (const s of missing) {
      if (refused.has(s.update)) continue;
      const why = room.blocker(s.name);
      if (why !== null) refuse(s, new RefRejected("refname conflict", why));
    }
    session.prepare(this.changes(steps.filter((s) => !refused.has(s.update))));
  }

  private check(s: Step, raw: RawRef, prefix: BStr): void {
    const want = s.old;
    if (raw.oid !== undefined) s.had = raw.oid;
    s.replacesSymref = raw.symref !== undefined;
    if (want === undefined) {
      if (raw.symref !== undefined) s.had = this.refs.oid(s.name);
      return;
    }
    if (raw.symref !== undefined) {
      let at: ReturnType<RefStore["resolve"]>;
      try {
        at = this.refs.resolve(s.name);
      } catch (e) {
        throw e instanceof GitError ? new GitError("REF_INVALID", `${prefix}error reading reference`) : e;
      }
      s.had = at?.oid ?? null;
      if (want === null) throw new RefRejected("reference already exists", prefix + (s.had === null ? "dangling symref already exists" : "reference already exists"));
      if (want.symref !== undefined) {
        if (want.symref !== raw.symref) throw new RefRejected("incorrect old value provided", `verifying symref target: '${s.update.name}': is at ${raw.symref} but expected ${want.symref}`);
        return;
      }
      if (s.had === null) throw new RefRejected("reference does not exist", `${prefix}reference is missing but expected ${want.oid}`);
    }
    if (want === null) throw new RefRejected("reference already exists", `${prefix}reference already exists`);
    if (want.symref !== undefined) throw new RefRejected("expected symref but found regular ref", `${prefix}expected symref with target '${want.symref}': but is a regular ref`);
    if (s.had !== null && isNullOid(s.had)) throw new RefRejected("reference does not exist", `${prefix}reference is missing but expected ${want.oid}`);
    if (s.had !== want.oid) throw new RefRejected("incorrect old value provided", `${prefix}is at ${s.had} but expected ${want.oid}`);
  }

  private changes(steps: Step[]): RefChange[] {
    const out: RefChange[] = [];
    const zero = this.o.algo.nullOid;
    let id: ReturnType<RefStoreOptions["identity"]> | null = null;
    // Files are written one after the other, so a new symbolic ref sees what came before it.
    const written = this.refs.backend.format === "files" ? new Map<BStr, RawRef>() : null;
    const valueOf = (target: BStr): Oid | null => {
      for (let i = 0; i < 6; i++) {
        const w = written?.get(target);
        if (!w) return this.refs.oid(target);
        if (w.oid !== undefined) return w.oid;
        target = w.symref;
      }
      return null;
    };
    for (const s of steps) {
      if (s.passing) continue;
      const u = s.update;
      const c: RefChange = { name: s.name };
      if (u.new !== undefined) c.value = u.new;
      if (u.createReflog) c.forceLog = true;
      if (u.keepLog) c.keepLog = true;
      out.push(c);
      if (u.new === undefined || u.skipLog) continue;
      const next = u.new === null ? null : (u.new.oid ?? valueOf(u.new.symref!));
      if (u.new) written?.set(s.name, u.new);
      const log = { old: s.had ?? zero, new: next ?? zero, ...(id ??= this.o.identity()), message: u.message ?? "" };
      // Writing the value that is there already shows up only where symbolic refs lead to it.
      if (next === null ? u.new === null && s.replacesSymref : u.new!.oid === undefined || s.had !== next || s.replacesSymref) c.log = log;
      const symbolic = u.new !== null && u.new.symref !== undefined;
      const also = (name: BStr, l: typeof log): void => void out.push({ name, log: l, ...(u.createReflog ? { forceLog: true } : {}) });
      if (!symbolic || next !== null) for (const via of s.chain) also(via.name, log);
      // The log of HEAD does not follow a new symbolic ref to its object.
      if ([s, ...s.chain].some((x) => x.sideLog)) also("HEAD", symbolic ? { ...log, new: zero } : log);
    }
    return out;
  }

  prepare(opts: { initial?: boolean } = {}): void {
    if (this.state !== "open") throw fatal("transaction is not open");
    if (this.o.quarantined) throw fatal("ref updates forbidden inside quarantine environment");
    if (this.twice !== null) throw new GitError("REF_CONFLICT", `multiple updates for ref '${this.twice}' not allowed`);
    const lines = (): BStr => this.hookLines();
    const undo = (): void => this.abort();
    askHook(this.o.hook, "preparing", lines, undo);
    try {
      if (this.updates.length) this.lockAll(opts.initial ?? false);
    } catch (e) {
      this.state = "closed";
      this.session?.abort();
      throw e;
    }
    askHook(this.o.hook, "prepared", lines, undo);
    this.state = "prepared";
  }

  commit(opts: { initial?: boolean } = {}): void {
    if (this.state === "open") this.prepare(opts);
    if (this.state !== "prepared") throw fatal("transaction is closed");
    this.state = "closed";
    this.session?.commit();
    if (!opts.initial) this.o.hook?.("committed", () => this.hookLines());
  }

  abort(): void {
    if (this.state === "closed") return;
    this.state = "closed";
    this.session?.abort();
    this.o.hook?.("aborted", () => this.hookLines());
  }
}
