import { splitSignature } from "../commit/signature.js";
import { parseHeaders } from "../objects/commit.js";
import type { ObjectType, Oid } from "../objects/hash.js";
import type { FullObjectInfo } from "../objects/odb.js";
import type { Repository } from "../repository.js";
import { bin, type BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";

export type RefKind = "branch" | "remote" | "tag" | "other" | "root" | "detached";

export function refKind(name: BStr): RefKind {
  if (name.startsWith("refs/heads/")) return "branch";
  if (name.startsWith("refs/tags/")) return "tag";
  if (name.startsWith("refs/remotes/")) return "remote";
  return name.startsWith("refs/") ? "other" : "root";
}

export interface MessageParts {
  /** The message without leading blank lines, signature included. */
  whole: BStr;
  /** First paragraph with its line breaks. */
  subject: BStr;
  /** What follows the subject, without and with the signature. */
  body: BStr;
  signedBody: BStr;
  signature: BStr;
}

/** An object as the format atoms look at it, read only as far as needed. */
export class ObjectView {
  private known: FullObjectInfo | null = null;
  private data: BStr | null = null;
  private parsed: { key: BStr; value: BStr }[] | null = null;
  private bodyAt = 0;
  private parts: MessageParts | null = null;

  constructor(
    readonly repo: Repository,
    readonly oid: Oid,
    /** Ref that led here, for messages. */
    readonly ref: BStr,
    /** Types that tags looked at so far gave to their objects. */
    private readonly claims: Map<Oid, BStr> | null = null,
  ) {}

  private missing(): Error {
    return fatal(`missing object ${this.oid} for ${this.ref}`, "OBJECT_NOT_FOUND");
  }

  get info(): FullObjectInfo {
    if (!this.known) {
      this.known = this.repo.odb.tryInfo(this.oid);
      if (!this.known) throw this.missing();
    }
    return this.known;
  }
  get exists(): boolean {
    this.known ??= this.repo.odb.tryInfo(this.oid);
    return this.known !== null;
  }
  get type(): ObjectType {
    return this.info.type;
  }
  get raw(): BStr {
    if (this.data === null) {
      const o = this.repo.odb.tryRead(this.oid);
      if (!o) throw this.missing();
      this.data = bin(o.data);
    }
    return this.data;
  }

  private get headers(): { key: BStr; value: BStr }[] {
    if (!this.parsed) {
      const { headers, body } = parseHeaders(this.raw);
      this.parsed = headers;
      this.bodyAt = body;
    }
    return this.parsed;
  }
  /** First value of a header of a commit or tag; null when there is none. */
  header(key: BStr): BStr | null {
    return this.headers.find((h) => h.key === key)?.value ?? null;
  }
  get parents(): Oid[] {
    return this.repo.node(this.oid).parents.slice();
  }

  get message(): MessageParts {
    if (this.parts) return this.parts;
    void this.headers;
    const text = this.raw.slice(this.bodyAt).replace(/^\n+/, "");
    const { payload, signature } = splitSignature(text);
    let end = payload.search(/\n\r?\n/);
    let rest: number;
    if (end < 0) {
      end = payload.endsWith("\n") ? payload.length - 1 : payload.length;
      rest = payload.length;
    } else {
      rest = end;
      while (rest < payload.length && (payload[rest] === "\n" || (payload[rest] === "\r" && payload[rest + 1] === "\n"))) rest++;
    }
    return (this.parts = {
      whole: text,
      subject: payload.slice(0, end),
      body: payload.slice(rest),
      signedBody: text.slice(rest),
      signature,
    });
  }

  /** What a tag points at directly, and the type it says that has. */
  target(): { view: ObjectView; type: BStr } {
    const oid = this.header("object");
    const type = this.header("type");
    if (oid === null || type === null) throw fatal(`parse_object_buffer failed on ${this.oid} for ${this.ref}`, "OBJECT_CORRUPT");
    return { view: new ObjectView(this.repo, oid, this.ref, this.claims), type };
  }
  /** The object after all tags; complains and gives null when one of them lies about its target. */
  follow(): ObjectView | null {
    let v: ObjectView = this;
    while (v.type === "tag") {
      const next = v.target();
      const type = this.repo.odb.typeOf(next.view.oid);
      if (type !== next.type) {
        const { ctx } = this.repo;
        if (type === null) return null;
        ctx.error(`object ${next.view.oid} is a ${type}, not a ${next.type}`);
        ctx.error(`bad tag pointer to ${next.view.oid} in ${v.oid}`);
        return null;
      }
      v = next.view;
    }
    return v;
  }
  /** What an annotated tag finally points at; null for anything else. */
  peel(): ObjectView | null {
    if (this.type !== "tag") return null;
    let v: ObjectView = this;
    while (v.type === "tag") {
      const next = v.target();
      const before = this.claims?.get(next.view.oid) ?? next.type;
      if (before !== next.type) {
        this.repo.ctx.error(`object ${next.view.oid} is a ${before}, not a ${next.type}`);
        this.repo.ctx.error(`bad tag pointer to ${next.view.oid} in ${v.oid}`);
        throw fatal(`parse_object_buffer failed on ${v.oid} for ${this.ref}`, "OBJECT_CORRUPT");
      }
      const type = this.repo.odb.typeOf(next.view.oid);
      if (type !== next.type) {
        if (type !== null) this.repo.ctx.error(`object ${next.view.oid} is a ${next.type}, not a ${type}`);
        throw fatal("bad tag", "OBJECT_CORRUPT");
      }
      this.claims?.set(next.view.oid, type);
      v = next.view;
    }
    return v;
  }
}

/** The commit an object leads to; says what it is when there is none. */
export function commitBehind(repo: Repository, oid: Oid): Oid | null {
  const c = repo.peelTo(oid, "commit");
  if (c === null && repo.odb.has(oid)) repo.ctx.error(`object ${oid} is a ${repo.odb.typeOf(repo.peelTag(oid) ?? oid)}, not a commit`);
  return c;
}

/** One line of output of for-each-ref, branch or tag. */
export class RefItem {
  readonly object: ObjectView;
  private target: ObjectView | null | undefined;
  /** Commit behind the ref, once findCommit() has looked. */
  commit: Oid | null | undefined;
  /** What the ref leads to instead of a commit, until somebody was told. */
  private other: ObjectType | null = null;

  constructor(
    readonly repo: Repository,
    readonly name: BStr,
    readonly oid: Oid,
    readonly symref: BStr | null = null,
    readonly kind: RefKind = refKind(name),
    claims: Map<Oid, BStr> | null = null,
  ) {
    this.object = new ObjectView(repo, oid, name, claims);
  }

  get peeled(): ObjectView | null {
    if (this.target === undefined) this.target = this.object.peel();
    return this.target;
  }
  /** Commit behind the ref, or null for refs to other things and tags that lie about their target. */
  findCommit(o: { explain?: boolean } = {}): Oid | null {
    if (this.commit === undefined) {
      const v = this.repo.odb.has(this.oid) ? this.object.follow() : null;
      this.commit = v?.type === "commit" ? v.oid : null;
      if (v && this.commit === null) this.other = v.type;
    }
    if (o.explain && this.other !== null) {
      this.repo.ctx.error(`object ${this.oid} is a ${this.other}, not a commit`);
      this.other = null;
    }
    return this.commit;
  }
}
