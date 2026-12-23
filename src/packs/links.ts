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

/**
 * What a commit or tag points at: the tree and then the parents, or the one
 * target. `as` notes what an object is used as and gives null when it is known to be
 * something else. Null, after telling why, when the header cannot be parsed.
 */
export function headerLinks<T>(
  ctx: Context,
  algo: HashAlgo,
  type: "commit" | "tag",
  oid: Oid,
  data: Uint8Array,
  graft: readonly Oid[] | undefined,
  as: (type: ObjectType, oid: Oid) => T | null,
): T[] | null {
  const s = bin(data);
  const { hexsz } = algo;
  const say = (m: string): null => {
    ctx.error(m);
    return null;
  };
  if (type === "tag") {
    if (data.length < hexsz + 24) return null;
    const m = /^object ([0-9a-fA-F]+)\ntype ([^\n]*)\ntag [^\n]*\n/.exec(s);
    if (!m || m[1]!.length !== hexsz) return null;
    const kind = m[2]!;
    if (kind.length > 19) return null;
    if (!isObjectType(kind)) return say(`unknown tag type '${kind}' in ${oid}`);
    const target = m[1]!.toLowerCase();
    const to = as(kind, target);
    return to ? [to] : say(`bad tag pointer to ${target} in ${oid}`);
  }
  const idAt = (at: number): Oid | null => {
    const id = s.slice(at, at + hexsz);
    return s[at + hexsz] === "\n" && /^[0-9a-f]+$/i.test(id) && id.length === hexsz ? id.toLowerCase() : null;
  };
  if (!s.startsWith("tree ") || s[5 + hexsz] !== "\n" || s.length === 6 + hexsz) return say(`bogus commit object ${oid}`);
  const tree = idAt(5);
  if (!tree) return say(`bad tree pointer in commit ${oid}`);
  const root = as("tree", tree);
  if (!root) return say(`bad tree pointer ${tree} in commit ${oid}`);
  const out = [root];
  for (let at = 6 + hexsz; s.startsWith("parent ", at); at += 8 + hexsz) {
    const p = idAt(at + 7);
    if (!p) return say(`bad parents in commit ${oid}`);
    // The real parents are not looked at when others were put in their place.
    const parent = graft ? null : as("commit", p);
    if (parent) out.push(parent);
    else if (!graft) return say(`bad parent ${p} in commit ${oid}`);
  }
  for (const p of graft ?? []) {
    const parent = as("commit", p);
    if (!parent) return say(`bad graft parent ${p} in commit ${oid}`);
    out.push(parent);
  }
  return out;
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
    const links = headerLinks(this.ctx, this.algo, type, oid, data, this.grafts.get(oid), (t, o) => (this.as(t, o) ? { type: t, oid: o } : null));
    if (!links) throw broken();
    return links;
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
