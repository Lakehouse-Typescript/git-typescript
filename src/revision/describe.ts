import { parseTag } from "../objects/commit.js";
import type { Oid } from "../objects/hash.js";
import type { CommitNode, Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { GitError } from "../util/errors.js";
import { wildmatch } from "../util/wildmatch.js";
import { splitIdent } from "../ident.js";
import { CommitQueue } from "./graph.js";
import { revisions } from "./parse.js";

/** Names for commits made from the closest tag: "v1.2-4-gabcdef0". */

export interface DescribeOptions {
  /** Use any ref, not only tags. */
  all?: boolean;
  /** Also use tags without a tag object. */
  tags?: boolean;
  long?: boolean;
  firstParent?: boolean;
  /** Digits of the commit id; 0 shows only the tag, null picks a length. */
  abbrev?: number | null;
  /** How many tags to compare; 0 wants an exact match. */
  candidates?: number;
  match?: readonly BStr[];
  exclude?: readonly BStr[];
  /** Fall back to the commit id. */
  always?: boolean;
  debug?: (line: BStr) => void;
  /** Leave out the warning about renamed tags. */
  quiet?: boolean;
}

const MAX_CANDIDATES = 28;

const enum Rank {
  Ref,
  Light,
  Annotated,
}
const RANK_NAMES = ["head", "lightweight", "annotated"];

interface Name {
  path: BStr;
  rank: Rank;
  tag: Oid | null;
  date: number;
}
interface Candidate {
  name: Name;
  depth: number;
  bit: number;
  order: number;
}

/** No tag leads to the commit. */
export class Undescribable extends GitError {
  override readonly name = "Undescribable";
  constructor(message: string) {
    super("NOT_FOUND", message);
  }
}

export class Describer {
  private readonly names = new Map<Oid, Name>();
  private readonly max: number;
  private readonly warned = new Set<Name>();

  constructor(
    readonly repo: Repository,
    readonly o: DescribeOptions = {},
  ) {
    this.max = Math.min(MAX_CANDIDATES, Math.max(0, o.candidates ?? 10));
    this.collect();
  }

  get empty(): boolean {
    return this.names.size === 0;
  }

  private wanted(ref: BStr): boolean {
    const { all, match = [], exclude = [] } = this.o;
    const lead = ["refs/tags/", "refs/heads/", "refs/remotes/"].find((p) => ref.startsWith(p));
    if (!all && lead !== "refs/tags/") return false;
    if (!match.length && !exclude.length) return true;
    if (lead === undefined) return false;
    const short = ref.slice(lead.length);
    return !exclude.some((p) => wildmatch(p, short)) && (!match.length || match.some((p) => wildmatch(p, short)));
  }

  private collect(): void {
    const { odb, refs } = this.repo;
    for (const r of refs.list(this.o.all ? "" : "refs/tags/")) {
      if (!r.oid || !this.wanted(r.name)) continue;
      const peeled = this.repo.peelTag(r.oid) ?? r.oid;
      if (odb.typeOf(peeled) === null) continue;
      const annotated = peeled !== r.oid;
      const isTag = r.name.startsWith("refs/tags/");
      const rank = !isTag ? Rank.Ref : annotated ? Rank.Annotated : Rank.Light;
      const path = r.name.slice(this.o.all ? 5 : 10);
      const old = this.names.get(peeled);
      const name: Name = { path, rank, tag: annotated ? r.oid : null, date: rank === Rank.Annotated ? this.taggerDate(r.oid) : 0 };
      if (!old || old.rank < rank || (old.rank === Rank.Annotated && rank === Rank.Annotated && old.date < name.date)) this.names.set(peeled, name);
    }
  }

  private taggerDate(tag: Oid): number {
    const t = parseTag(this.repo.odb.read(tag, "tag").data, tag);
    return (t.tagger && splitIdent(t.tagger)?.date?.time) || 0;
  }

  private usable(n: Name): boolean {
    return this.o.all || n.rank === Rank.Annotated || (this.o.tags === true && n.rank === Rank.Light);
  }

  /** The text for a name; tags that were renamed show the name they were made with. */
  private show(n: Name): { text: BStr; renamed: boolean } {
    if (n.tag !== null) {
      const t = parseTag(this.repo.odb.read(n.tag, "tag").data, n.tag);
      const lead = this.o.all ? "tags/" : "";
      if (lead + t.tag !== n.path && n.rank === Rank.Annotated) {
        if (!this.o.quiet && !this.warned.has(n)) this.repo.ctx.warning(`tag '${n.path}' is externally known as '${t.tag}'`);
        this.warned.add(n);
        return { text: lead + t.tag, renamed: true };
      }
    }
    return { text: n.path, renamed: false };
  }

  private suffix(depth: number, oid: Oid): BStr {
    return `-${depth}-g${revisions(this.repo).abbrev(oid, this.o.abbrev ?? null)}`;
  }

  /** `label` is what the person typed. Throws when there is no name. */
  describe(oid: Oid, label: BStr = oid): BStr {
    const { o, repo } = this;
    o.debug?.(`describe ${label}`);
    const exact = this.names.get(oid);
    if (exact && this.usable(exact)) {
      const { text, renamed } = this.show(exact);
      const next = exact.tag === null ? oid : parseTag(repo.odb.read(exact.tag, "tag").data, exact.tag).object;
      return o.long || renamed ? text + this.suffix(0, next) : text;
    }
    if (this.max === 0) throw new Undescribable(`no tag exactly matches '${oid}'`);
    o.debug?.("No exact match on refs or tags, searching to describe");
    const best = this.search(repo.node(oid));
    if (typeof best === "number") {
      if (o.always) return o.abbrev === 0 ? oid : revisions(repo).abbrev(oid, o.abbrev ?? null);
      if (best > 0) throw new Undescribable(`No annotated tags can describe '${oid}'.\nHowever, there were unannotated tags: try --tags.`);
      throw new Undescribable(`No tags can describe '${oid}'.\nTry --always, or create some tags.`);
    }
    const { text, renamed } = this.show(best.name);
    return o.abbrev === 0 && !renamed ? text : text + this.suffix(best.depth, oid);
  }

  /** The best tag, or how many unusable tags were seen when there is none. */
  private search(start: CommitNode): Candidate | number {
    const { o, repo } = this;
    const found: Candidate[] = [];
    const limit = Math.min(this.max, this.names.size);
    // One bit per candidate that reaches the commit.
    const reach = new Map<Oid, bigint>([[start.oid, 0n]]);
    const queue = new CommitQueue();
    queue.push(start);
    let seen = 0;
    let light = 0;
    let annotated = 0;
    let gaveUp: Oid | null = null;
    const advance = (c: CommitNode): void => {
      const flags = reach.get(c.oid)!;
      for (const p of o.firstParent ? c.parents.slice(0, 1) : c.parents) {
        const f = reach.get(p);
        if (f === undefined) queue.push(repo.node(p));
        if (f === undefined || (f | flags) !== f) reach.set(p, (f ?? 0n) | flags);
      }
    };
    for (let c = queue.pop(); c; c = queue.pop()) {
      if (found.length === limit) {
        gaveUp = c.oid;
        queue.push(c);
        break;
      }
      seen++;
      const n = this.names.get(c.oid);
      if (n) {
        if (this.usable(n)) {
          found.push({ name: n, depth: seen - 1, bit: found.length, order: found.length });
          reach.set(c.oid, reach.get(c.oid)! | (1n << BigInt(found.length - 1)));
          if (n.rank === Rank.Annotated) annotated++;
        } else light++;
      }
      const flags = reach.get(c.oid)!;
      for (const t of found) if (!(flags & (1n << BigInt(t.bit)))) t.depth++;
      if (annotated && !queue.size) {
        // What is left is reachable from here, so it cannot change who is best if the best ones reach this.
        const least = Math.min(...found.map((t) => t.depth));
        if (found.every((t) => t.depth > least || flags & (1n << BigInt(t.bit)))) {
          o.debug?.(`finished search at ${c.oid}`);
          break;
        }
      }
      advance(c);
    }
    if (!found.length) return light;
    found.sort((a, b) => a.depth - b.depth || a.order - b.order);
    const best = found[0]!;
    // Its depth is only known once everything left is reachable from it.
    const mine = 1n << BigInt(best.bit);
    const open = new Set<Oid>();
    for (const c of queue) if (!(reach.get(c.oid)! & mine)) open.add(c.oid);
    for (let c = queue.pop(); c; c = queue.pop()) {
      seen++;
      const flags = reach.get(c.oid)!;
      if (open.delete(c.oid)) best.depth++;
      else if (!open.size) break;
      for (const p of o.firstParent ? c.parents.slice(0, 1) : c.parents) {
        const f = reach.get(p);
        if (f === undefined) {
          queue.push(repo.node(p));
          if (!(flags & mine)) open.add(p);
        } else if (flags & mine) open.delete(p);
        reach.set(p, (f ?? 0n) | flags);
      }
    }
    if (o.debug) {
      for (const t of found) o.debug(` ${RANK_NAMES[t.name.rank]!.padEnd(11)} ${String(t.depth).padStart(8)} ${t.name.path}`);
      o.debug(`traversed ${seen} commits`);
      if (gaveUp) o.debug(`found ${this.max} tags; gave up search at ${gaveUp}`);
    }
    return best;
  }

  /** Like describe, but null when there is no name. */
  tryDescribe(oid: Oid): BStr | null {
    if (this.empty && !this.o.always) return null;
    try {
      return this.describe(oid);
    } catch (e) {
      if (e instanceof Undescribable) return null;
      throw e;
    }
  }
}
