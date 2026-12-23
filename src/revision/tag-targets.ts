import { parseTag } from "../objects/commit.js";
import type { ObjectType, Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { GitError } from "../util/errors.js";

interface Named {
  readonly oid: Oid;
  readonly name: BStr;
  readonly exclude: boolean;
}

const bad = (name: BStr): GitError => new GitError("OBJECT_TYPE_MISMATCH", `bad object ${name}`);

/** Finds the commits that revisions stand for. Tags have to be right about the type of what they point to. */
export class TagTargets {
  /** What the objects are, or what a tag takes them for. */
  private readonly kinds = new Map<Oid, ObjectType>();
  private readonly commits: Oid[] = [];
  private readonly targets = new Map<Oid, Oid | null>();
  constructor(
    private readonly repo: Repository,
    items: readonly Named[],
    /** Told about objects that are not there; true when that does not matter. */
    private readonly lost: (oid: Oid) => boolean,
  ) {
    for (const it of items) this.meet(it);
  }

  private meet({ oid, name }: Named): void {
    const type = this.repo.odb.tryInfo(oid)?.type;
    if (!type) return;
    const taken = this.kinds.get(oid);
    if (taken === undefined) this.kinds.set(oid, type);
    else if (taken !== type) {
      this.repo.ctx.error(`object ${oid} is a ${taken}, not a ${type}`);
      throw bad(name);
    }
    if (type === "commit") this.commits.push(oid);
    else if (type === "tag" && taken === undefined && this.target(oid) === null) throw bad(name);
  }

  /** What a tag points to; null, with a complaint, when that is known to be something else than it says. */
  private target(tag: Oid): Oid | null {
    let at = this.targets.get(tag);
    if (at === undefined) this.targets.set(tag, (at = this.follow(tag)));
    return at;
  }
  private follow(tag: Oid): Oid | null {
    const { object, type } = parseTag(this.repo.odb.read(tag, "tag").data, tag);
    const is = this.kinds.get(object) ?? (type !== "tree" && this.commits.some((c) => this.repo.node(c).tree === object) ? "tree" : type);
    this.kinds.set(object, is);
    if (is === type) return object;
    this.repo.ctx.error(`object ${object} is a ${is}, not a ${type}`);
    this.repo.ctx.error(`bad tag pointer to ${object} in ${tag}`);
    return null;
  }

  /** The commit an item leads to, or null when it is about something else. */
  commit({ oid, exclude }: Named): Oid | null {
    const { odb, ctx } = this.repo;
    let type = this.kinds.get(oid);
    if (type === undefined) return this.repo.peelTo(oid, "commit");
    while (type === "tag") {
      const at = this.target(oid);
      if (at === null) {
        if (exclude) return null;
        throw bad(oid);
      }
      const is = odb.tryInfo(at)?.type;
      type = this.kinds.get(at);
      if (is !== type) {
        if (is) ctx.error(`object ${at} is a ${type}, not a ${is}`);
        if (exclude || (!is && this.lost(at))) return null;
        throw is ? bad(at) : new GitError("OBJECT_NOT_FOUND", `bad object ${at}`);
      }
      oid = at;
    }
    return type === "commit" ? oid : null;
  }
}
