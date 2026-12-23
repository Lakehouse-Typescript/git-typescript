import type { Context } from "../context.js";
import { S_IFDIR, S_IFGITLINK, S_IFMT } from "../platform/types.js";
import type { HashAlgo, ObjectType, Oid } from "../objects/hash.js";
import { isObjectType } from "../objects/hash.js";
import { parseTree } from "../objects/tree.js";
import { bin } from "../util/bytes.js";
import { fatal, GitError } from "../util/errors.js";

export interface Link {
  type: ObjectType;
  oid: Oid;
}

/** Knows what type each object of a set of objects was used as, and which ones it needs. */
export class LinkCheck {
  private readonly kinds = new Map<Oid, ObjectType>();
  private readonly needed = new Set<Oid>();

  constructor(
    private readonly ctx: Context,
    private readonly algo: HashAlgo,
    /** Commits with other parents than they say, such as those where a shallow history ends. */
    private readonly grafts: ReadonlyMap<Oid, readonly Oid[]> = new Map(),
  ) {}

  private as(type: ObjectType, oid: Oid): boolean {
    const have = this.kinds.get(oid);
    if (have === undefined) this.kinds.set(oid, type);
    else if (have !== type) {
      this.ctx.error(`object ${oid} is a ${have}, not a ${type}`);
      return false;
    }
    return true;
  }

  /** Take in an object that is present. Dies when it cannot be what it claims. */
  parse(type: ObjectType, oid: Oid, data: Uint8Array): Link[] {
    const broken = (): GitError => fatal(`invalid ${type}`);
    if (!this.as(type, oid)) throw broken();
    if (type === "blob" || type === "tree") return [];
    const s = bin(data);
    const { hexsz } = this.algo;
    const out: Link[] = [];
    if (type === "commit") {
      const say = (m: string): GitError => {
        this.ctx.error(`${m} commit ${oid}`);
        return broken();
      };
      const idAt = (at: number): Oid | null => {
        const id = s.slice(at, at + hexsz);
        return s[at + hexsz] === "\n" && /^[0-9a-f]+$/i.test(id) && id.length === hexsz ? id.toLowerCase() : null;
      };
      if (!s.startsWith("tree ") || s[5 + hexsz] !== "\n") throw say("bogus");
      const tree = idAt(5);
      if (!tree) throw say("bad tree pointer in");
      if (!this.as("tree", tree)) throw say(`bad tree pointer ${tree} in`);
      out.push({ type: "tree", oid: tree });
      const graft = this.grafts.get(oid);
      for (let at = 6 + hexsz; s.startsWith("parent ", at); at += 8 + hexsz) {
        const p = idAt(at + 7);
        if (!p) throw say("bad parents in");
        if (!this.as("commit", p)) throw say(`bad parent ${p} in`);
        if (!graft) out.push({ type: "commit", oid: p });
      }
      if (graft) for (const p of graft) out.push({ type: "commit", oid: p });
      return out;
    }
    const m = /^object ([0-9a-fA-F]+)\ntype ([^\n]*)\ntag [^\n]*\n/.exec(s);
    if (!m || m[1]!.length !== hexsz) throw broken();
    const target = m[1]!.toLowerCase();
    const kind = m[2]!;
    if (!isObjectType(kind)) {
      this.ctx.error(`unknown tag type '${kind}' in ${oid}`);
      throw broken();
    }
    if (!this.as(kind, target)) {
      this.ctx.error(`bad tag pointer to ${target} in ${oid}`);
      throw broken();
    }
    return [{ type: kind, oid: target }];
  }

  /** Links of a parsed object; those of a tree are read here. */
  follow(type: ObjectType, oid: Oid, data: Uint8Array, links: Link[]): Link[] {
    if (type === "tree") {
      const unreachable = (): GitError => fatal(`Not all child objects of ${oid} are reachable`);
      let entries;
      try {
        entries = parseTree(data, this.algo);
      } catch (e) {
        if (!(e instanceof GitError)) throw e;
        this.ctx.error(e.message);
        throw unreachable();
      }
      for (const e of entries) {
        const kind = e.mode & S_IFMT;
        if (kind === S_IFGITLINK) continue;
        const t = kind === S_IFDIR ? "tree" : "blob";
        if (!this.as(t, e.oid)) throw unreachable();
        links.push({ type: t, oid: e.oid });
      }
    }
    for (const l of links) this.needed.add(l.oid);
    return links;
  }

  /** Objects that others point at, with the type they must have. */
  *wanted(): Generator<Link> {
    for (const oid of this.needed) yield { oid, type: this.kinds.get(oid)! };
  }
}
