import type { Context } from "../context.js";
import { isNullOid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { revisions } from "../revision/parse.js";
import type { BStr } from "../util/bytes.js";
import { fatal, GitError } from "../util/errors.js";
import { unquoteC } from "../util/quote.js";
import type { RawRef } from "./backend.js";
import { isValidRefName } from "./names.js";
import type { RefTransaction, UpdateOptions } from "./transaction.js";

export interface StreamOptions {
  nul: boolean;
  batch: boolean;
  base: UpdateOptions;
}

type Field = { value: BStr; given: boolean };
const NONE: Field = { value: "", given: false };

/** Carries out the update-ref instructions read from standard input. */
export class UpdateStream {
  private txn: RefTransaction;
  private state: "implicit" | "started" | "prepared" | "closed" = "implicit";
  private noDeref: boolean;
  private shown = 0;
  /** Line or record being read, and how far. */
  private text: BStr = "";
  private at = 0;
  private command = "";

  constructor(
    private readonly ctx: Context,
    private readonly repo: Repository,
    private readonly o: StreamOptions,
  ) {
    this.txn = repo.refs.transaction({ batch: o.batch });
    this.noDeref = !!o.base.noDeref;
  }

  run(): void {
    const { nul } = this.o;
    for (let l = this.next(); l !== null; l = this.next()) {
      this.text = l;
      const first = l.charCodeAt(0);
      if (l === "") throw fatal("empty command in input");
      if (first === 32 || (first >= 9 && first <= 13)) throw fatal(l === "\n" && !nul ? "empty command in input" : `whitespace before command: ${l}`);
      const end = l.search(/[ \n]/);
      const word = end < 0 ? l : l.slice(0, end);
      const rest = end < 0 ? "" : l.slice(end);
      if (/^(start|prepare|commit|abort)$/.test(word) && rest === (nul ? "" : "\n")) this.control(word);
      else if (word in this.commands && rest[0] === " ") {
        if (this.state === "prepared") throw fatal("prepared transactions can only be closed");
        if (this.state === "closed") throw fatal("transaction is closed");
        this.command = word;
        this.at = end + 1;
        this.commands[word]!();
        if (word !== "option") {
          this.noDeref = !!this.o.base.noDeref;
          this.report();
        }
      } else throw fatal(`unknown command: ${l}`);
    }
    if (this.state === "implicit") {
      this.txn.commit();
      this.report();
    } else if (this.state === "started" || this.state === "prepared") {
      this.txn.abort();
    }
  }

  private next(): BStr | null {
    const { stdin } = this.ctx;
    if (this.o.nul) return stdin.readRecord(0);
    const line = stdin.readRecord(10, true);
    const end = line?.indexOf("\0") ?? -1;
    return end < 0 ? line : line!.slice(0, end);
  }

  private readonly commands: Record<string, () => void> = {
    update: () => {
      const ref = this.ref();
      const to = this.oid("new", ref, { empty: true });
      const from = this.oid("old", ref, { optional: true });
      this.finish(ref);
      this.txn.update(ref, to!, from, this.options());
    },
    create: () => {
      const ref = this.ref();
      const to = this.oid("new", ref, {})!;
      if (isNullOid(to)) throw fatal(`create ${ref}: zero <new-oid>`);
      this.finish(ref);
      this.txn.create(ref, to, this.options());
    },
    delete: () => {
      const ref = this.ref();
      const from = this.oid("old", ref, { optional: true });
      if (from !== undefined && isNullOid(from)) throw fatal(`delete ${ref}: zero <old-oid>`);
      this.finish(ref);
      this.txn.delete(ref, from, this.options());
    },
    verify: () => {
      const ref = this.ref();
      const from = this.oid("old", ref, { optional: true });
      this.finish(ref);
      this.txn.verify(ref, from ?? null, this.options());
    },
    "symref-update": () => {
      const ref = this.ref();
      const to = this.target(ref);
      const old = this.oldValue(ref);
      this.finish(ref);
      this.txn.symref(ref, to, old, this.options());
    },
    "symref-create": () => {
      const ref = this.ref();
      const to = this.target(ref);
      this.finish(ref);
      this.txn.symref(ref, to, null, this.options());
    },
    "symref-delete": () => {
      this.needNoDeref();
      const ref = this.ref();
      const old = this.name();
      this.finish(ref);
      this.txn.symrefDelete(ref, old === null ? undefined : { symref: old }, this.options());
    },
    "symref-verify": () => {
      this.needNoDeref();
      const ref = this.ref();
      const old = this.name();
      this.finish(ref);
      this.txn.symrefVerify(ref, old === null ? null : { symref: old });
    },
    option: () => {
      const o = this.text.slice(this.at);
      if (o !== (this.o.nul ? "no-deref" : "no-deref\n")) throw fatal(`option unknown: ${o}`);
      this.noDeref = true;
    },
  };

  private options(): UpdateOptions {
    return { ...this.o.base, noDeref: this.noDeref };
  }

  private needNoDeref(): void {
    if (!this.noDeref) throw fatal(`${this.command}: cannot operate with deref mode`);
  }

  private control(word: string): void {
    const { ctx, state } = this;
    if (state === "prepared" && (word === "start" || word === "prepare")) throw fatal("prepared transactions can only be closed");
    if (state === "closed" && word !== "start") throw fatal("transaction is closed");
    switch (word) {
      case "start":
        if (state === "started") throw fatal("cannot restart ongoing transaction");
        if (state === "closed") {
          this.txn = this.repo.refs.transaction({ batch: this.o.batch });
          this.shown = 0;
        }
        this.state = "started";
        break;
      case "prepare":
        this.closing(word, () => this.txn.prepare());
        this.state = "prepared";
        break;
      case "commit":
        this.closing(word, () => this.txn.commit());
        this.report();
        this.state = "closed";
        break;
      default:
        this.txn.abort();
        this.state = "closed";
    }
    ctx.out(`${word}: ok\n`);
    ctx.stdout.flush();
  }

  private closing(word: string, step: () => void): void {
    try {
      step();
    } catch (e) {
      throw e instanceof GitError && e.code !== "HOOK_REJECTED" ? new GitError(e.code, `${word}: ${e.message}`, { cause: e }) : e;
    }
  }

  /** Tell about updates that were set aside since the last time. */
  private report(): void {
    const news = this.txn.rejections.slice(this.shown);
    const zero = this.repo.algo.nullOid;
    const show = (r: RawRef | null | undefined): BStr => (r === undefined ? "(null)" : (r?.oid ?? zero));
    for (const r of news) this.ctx.error(r.message);
    for (const r of news) this.ctx.out(`rejected ${r.name} ${show(r.new)} ${show(r.old)} ${r.reason}\n`);
    this.shown += news.length;
  }

  // ---- fields

  private word(): BStr {
    if (this.text[this.at] === '"') {
      const q = unquoteC(this.text, this.at);
      if (q === null) throw fatal(`badly quoted argument: ${this.text.slice(this.at)}`);
      const c = this.text[q.end];
      if (c !== undefined && !/[ \t\n\r]/.test(c)) throw fatal(`unexpected character after quoted argument: ${this.text.slice(this.at)}`);
      this.at = q.end;
      return q.value;
    }
    const m = /^[^ \t\n\r]*/.exec(this.text.slice(this.at))![0];
    this.at += m.length;
    return m;
  }

  private checkName(name: BStr): BStr {
    if (!isValidRefName(name, { onelevel: true })) throw fatal(`invalid ref format: ${name}`);
    return name;
  }

  private ref(): BStr {
    let name: BStr;
    if (this.o.nul) {
      name = this.text.slice(this.at);
      this.at = this.text.length;
    } else name = this.word();
    if (name === "") throw fatal(`${this.command}: missing <ref>`);
    return this.checkName(name);
  }

  /** The next field of a line; null at the end of all input. */
  private field(ref: BStr): Field | null {
    if (this.o.nul) {
      const v = this.ctx.stdin.readRecord(0);
      return v === null ? null : { value: v, given: v !== "" };
    }
    const c = this.text[this.at];
    if (c === undefined) return null;
    if (c === "\n") return NONE;
    if (c !== " ") throw fatal(`${this.command} ${ref}: expected SP but got: ${this.text.slice(this.at)}`);
    this.at++;
    return { value: this.word(), given: true };
  }

  private parseOid(text: BStr): BStr | null {
    if (text === "") return this.repo.algo.nullOid;
    if (text.length === this.repo.algo.hexsz && /^0+$/.test(text)) return text;
    return revisions(this.repo).find(text, { idsOnly: true })?.oid ?? null;
  }

  private oid(which: "new" | "old", ref: BStr, o: { optional?: boolean; empty?: boolean }): BStr | undefined {
    const f = this.field(ref);
    const where = `${this.command} ${ref}`;
    if (f === null) throw fatal(`${where}: unexpected end of input when reading <${which}-oid>`);
    if (!f.given) {
      if (o.optional) return undefined;
      if (this.o.nul && o.empty) {
        this.ctx.warning(`${where}: missing <${which}-oid>, treating as zero`);
        return this.repo.algo.nullOid;
      }
      throw fatal(`${where}: missing <${which}-oid>`);
    }
    const oid = this.parseOid(f.value);
    if (oid === null) throw fatal(`${where}: invalid <${which}-oid>: ${f.value}`);
    return oid;
  }

  private name(): BStr | null {
    const f = this.field("");
    return f === null || f.value === "" ? null : this.checkName(f.value);
  }

  private target(ref: BStr): BStr {
    const to = this.name();
    if (to === null) throw fatal(`${this.command} ${ref}: missing <new-target>`);
    return to;
  }

  private oldValue(ref: BStr): RawRef | null | undefined {
    const how = this.field(ref);
    if (how === null) return undefined;
    if (how.value === "") {
      if (this.o.nul) this.field(ref);
      return undefined;
    }
    const where = `${this.command} ${ref}`;
    const f = this.field(ref);
    if (f === null || f.value === "") throw fatal(`${where}: expected old value`);
    if (how.value === "oid") {
      const oid = this.parseOid(f.value);
      if (oid === null) throw fatal(`${where}: invalid oid: ${f.value}`);
      return isNullOid(oid) ? null : { oid };
    }
    if (how.value !== "ref") throw fatal(`${where}: invalid arg '${how.value}' for old value`);
    if (!isValidRefName(f.value, { onelevel: true })) throw fatal(`${where}: invalid ref: ${f.value}`);
    return { symref: f.value };
  }

  private finish(ref: BStr): void {
    if (!this.o.nul && this.text[this.at] !== "\n") throw fatal(`${this.command} ${ref}: extra input: ${this.text.slice(this.at)}`);
  }
}
