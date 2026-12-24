import { isNullOid, type Oid } from "../objects/hash.js";
import { LOOKUP_RULES } from "../refs/names.js";
import type { Repository } from "../repository.js";
import { revisions } from "../revision/parse.js";
import { adviceOn } from "../util/advice.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { excluded, fillGlob, globPart, type Refspec } from "./refspec.js";
import type { RemoteRef } from "./remote-refs.js";

export type PushStatus =
  | "none"
  | "ok"
  | "up-to-date"
  | "non-fast-forward"
  | "fetch-first"
  | "needs-force"
  | "already-exists"
  | "stale"
  | "updated-since"
  | "no-delete"
  | "atomic"
  | "waiting"
  /** The helper program did not say what became of it. */
  | "unheard"
  | "refused"
  | "shallow";

/** What the server made of an update, when that differs from what was asked for. */
export interface PushReport {
  name?: BStr;
  old?: Oid;
  new?: Oid;
  forced?: boolean;
}

/** A change to one ref of the server. */
export interface PushUpdate {
  /** Name at the server. */
  name: BStr;
  /** The null id when the server does not have the ref yet. */
  old: Oid;
  /** The null id deletes. */
  new: Oid;
  /** Name of the ref here, or what the user typed; null for a deletion. */
  from: BStr | null;
  force: boolean;
  /** What the server's ref must still be. */
  lease?: Oid;
  /** The rules had to be bent. */
  forced: boolean;
  status: PushStatus;
  message: BStr | null;
  reports: PushReport[];
}

export interface MatchOptions {
  /** Delete refs that the refspecs cover and that are gone here. */
  prune?: boolean;
  /** Delete every other ref. */
  mirror?: boolean;
  /** Take annotated tags along. */
  followTags?: boolean;
  force?: boolean;
}

export interface Ours {
  name: BStr;
  oid: Oid;
}

/** What the refspecs that name something here stand for; null for those that delete. */
export type Sources = ReadonlyMap<Refspec, Ours | null>;

/** Look up what is to be pushed. Null after complaints. */
export function findSources(repo: Repository, specs: readonly Refspec[]): Sources | null {
  const ours = ourRefs(repo);
  const out = new Map<Refspec, Ours | null>();
  let failed = false;
  for (const s of specs) {
    if (s.pattern || s.matching || s.negative) continue;
    const from = s.src === "" ? null : sourceOf(repo, ours, s.src);
    if (typeof from === "string") {
      repo.ctx.error(from, "REF_NOT_FOUND");
      failed = true;
    } else out.set(s, from);
  }
  return failed ? null : out;
}

function ourRefs(repo: Repository): Ours[] {
  return repo.refs.list("refs/").flatMap((r) => (r.oid === null ? [] : [{ name: r.name, oid: r.oid }]));
}

function sourceOf(repo: Repository, ours: readonly Ours[], src: BStr): Ours | BStr {
  const here = findRefs(ours, src);
  if (here.length === 1) return here[0]!;
  if (here.length > 1) return `src refspec ${src} matches more than one`;
  const oid = revisions(repo).find(src)?.oid ?? null;
  return oid === null ? `src refspec ${src} does not match any` : { name: src, oid };
}

/** Work out which refs of the server a push changes. Null after complaints about refspecs. */
export function matchPush(repo: Repository, theirs: readonly RemoteRef[], specs: readonly Refspec[], sources: Sources, o: MatchOptions = {}): PushUpdate[] | null {
  return new Matcher(repo, theirs, specs, o).run(sources);
}

/** What a push would change, leaving out what does not work after complaining about it. */
export function matchForShow(repo: Repository, theirs: readonly RemoteRef[], specs: readonly Refspec[]): PushUpdate[] {
  return new Matcher(repo, theirs, specs, {}).tryAll();
}

class Matcher {
  private readonly ours: Ours[];
  private readonly theirs: RemoteRef[];
  private readonly updates = new Map<BStr, PushUpdate>();
  private failed = false;

  constructor(
    private readonly repo: Repository,
    theirs: readonly RemoteRef[],
    private readonly specs: readonly Refspec[],
    private readonly o: MatchOptions,
  ) {
    this.ours = ourRefs(repo);
    this.theirs = [...theirs];
  }

  run(sources: Sources): PushUpdate[] | null {
    for (const [s, from] of sources) this.assign(s, from);
    if (this.failed) return null;
    return this.finish();
  }

  tryAll(): PushUpdate[] {
    for (const s of this.specs) {
      if (s.pattern || s.matching || s.negative) continue;
      const from = s.src === "" ? null : sourceOf(this.repo, this.ours, s.src);
      if (typeof from === "string") this.complain(from);
      else this.assign(s, from);
    }
    return this.finish();
  }

  private finish(): PushUpdate[] {
    this.wide();
    if (this.o.followTags) this.followTags();
    if (this.o.prune || this.o.mirror) this.prune();
    for (const name of this.updates.keys()) if (excluded(this.specs, name)) this.updates.delete(name);
    // What the server has comes first, in its own order.
    const out: PushUpdate[] = [];
    for (const r of this.theirs) {
      const u = this.updates.get(r.name);
      if (!u) continue;
      out.push(u);
      this.updates.delete(r.name);
    }
    return [...out, ...this.updates.values()];
  }

  private complain(text: BStr): void {
    this.failed = true;
    this.repo.ctx.error(text);
  }

  private add(name: BStr, value: Oid, from: BStr | null, force: boolean): void {
    if (this.updates.has(name)) {
      this.complain(`dst ref ${name} receives from more than one src`);
      return;
    }
    const old = this.theirs.find((r) => r.name === name)?.oid ?? this.repo.algo.nullOid;
    this.updates.set(name, { name, old, new: value, from, force: force || !!this.o.force, forced: false, status: "none", message: null, reports: [] });
  }

  /** Find out which ref of the server a refspec means; `from` null deletes it. */
  private assign(s: Refspec, source: Ours | null): void {
    const { repo } = this;
    let { dst } = s;
    // An id of zeros deletes like nothing at all.
    const from = source && !isNullOid(source.oid) ? source : null;
    if (dst === null) {
      dst = source!.name;
      const target = repo.refs.resolve(dst);
      if (!target || (target.chain.length && target.name.startsWith("refs/") && !target.name.startsWith("refs/heads/"))) throw fatal(`${dst} cannot be resolved to branch`);
      if (target.chain.length) dst = target.name;
    }
    const there = findRefs(this.theirs, dst);
    let name: BStr;
    if (there.length === 1) name = there[0]!.name;
    else if (there.length > 1) {
      this.complain(`dst refspec ${dst} matches more than one`);
      return;
    } else if (dst.startsWith("refs/")) name = dst;
    else if (from === null) {
      this.complain(`unable to delete '${dst}': remote ref does not exist`);
      return;
    } else {
      const guess = this.guess(dst, from.name);
      if (guess === null) {
        this.explain(dst, from);
        return;
      }
      name = guess;
    }
    this.add(name, from?.oid ?? repo.algo.nullOid, from?.name ?? null, s.force);
  }

  /** Full name for a new ref: of the same kind as the one it comes from. */
  private guess(dst: BStr, from: BStr): BStr | null {
    const name = this.repo.refs.resolve(from)?.name ?? "";
    for (const kind of ["refs/heads/", "refs/tags/"]) if (name.startsWith(kind)) return kind + dst;
    return null;
  }

  private explain(dst: BStr, from: Ours): void {
    const { ctx, config, odb } = this.repo;
    this.complain(
      `The destination you provided is not a full refname (i.e.,\nstarting with "refs/"). We tried to guess what you meant by:\n\n- Looking for a ref that matches '${dst}' on the remote side.\n- Checking if the <src> being pushed ('${from.name}')\n  is a ref in "refs/{heads,tags}/". If so we add a corresponding\n  refs/{heads,tags}/ prefix on the remote side.\n\nNeither worked, so we gave up. You must fully qualify the ref.`,
    );
    if (!adviceOn(ctx, config, "pushUnqualifiedRefname")) return;
    const type = odb.typeOf(from.oid);
    if (type === null) {
      ctx.hint(`The <src> part of the refspec ('${from.name}') is an object ID that doesn't exist.`);
      return;
    }
    const suggest = type === "commit" ? "create a new branch" : type === "tag" ? "create a new tag" : `tag a new ${type}`;
    ctx.hint(`The <src> part of the refspec is a ${type} object.\nDid you mean to ${suggest} by pushing to\n'${from.name}:refs/${type === "commit" ? "heads" : "tags"}/${dst}'?`);
  }

  /** Patterns, and the branches that both sides have. */
  private wide(): void {
    const matching = this.specs.find((s) => s.matching);
    const patterns = this.specs.filter((s) => s.pattern && !s.negative);
    if (!matching && !patterns.length) return;
    for (const r of this.ours) {
      // Refs directly below refs/, such as the stash, only go when they are named.
      if (!r.name.includes("/", 5)) continue;
      const to = this.destination(r.name, patterns, matching);
      if (to && !this.updates.has(to.name)) this.add(to.name, r.oid, r.name, to.force);
    }
  }

  private destination(name: BStr, patterns: readonly Refspec[], matching: Refspec | undefined): { name: BStr; force: boolean } | null {
    for (const s of patterns) {
      const part = globPart(s.src, name);
      if (part !== null) return { name: s.dst === null ? name : fillGlob(s.dst, part), force: s.force };
    }
    if (matching && name.startsWith("refs/heads/") && this.theirs.some((t) => t.name === name)) return { name, force: matching.force };
    return null;
  }

  private followTags(): void {
    const { repo } = this;
    const values = [...this.updates.values()].map((u) => u.new).filter((x) => x !== repo.algo.nullOid);
    // What the server has already counts as well.
    for (const t of this.theirs) if (!this.updates.has(t.name) && repo.odb.has(t.oid, true)) values.push(t.oid);
    const tags = this.ours.flatMap((r) => {
      if (!r.name.startsWith("refs/tags/") || this.theirs.some((t) => t.name === r.name) || this.updates.has(r.name)) return [];
      const commit = repo.odb.typeOf(r.oid) === "tag" ? repo.peelTo(r.oid, "commit") : null;
      return commit === null ? [] : [{ ...r, commit }];
    });
    if (!tags.length) return;
    const tips = values.flatMap((v) => repo.peelTo(v, "commit") ?? []);
    const covered = reachable(repo, tips, new Set(tags.map((t) => t.commit)));
    for (const t of tags) if (covered.has(t.commit)) this.add(t.name, t.oid, t.name, false);
  }

  private prune(): void {
    const { nullOid } = this.repo.algo;
    const specs = this.specs.filter((s) => !s.negative);
    for (const r of this.theirs) {
      if (this.updates.has(r.name) || excluded(this.specs, r.name)) continue;
      const src = this.origin(r.name, specs);
      if (this.o.mirror || (src !== null && !this.ours.some((x) => x.name === src))) this.add(r.name, nullOid, null, false);
    }
  }

  /** The ref here that a ref of the server would come from. */
  private origin(name: BStr, specs: readonly Refspec[]): BStr | null {
    for (const s of specs) {
      if (s.matching) {
        if (name.startsWith("refs/heads/")) return name;
        continue;
      }
      const dst = s.dst ?? s.src;
      let src: BStr | null = null;
      if (s.pattern) {
        const part = globPart(dst, name);
        if (part !== null) src = fillGlob(s.src, part);
      } else if (dst === name) src = s.src;
      if (src !== null) return src;
    }
    return null;
  }
}

/** Refs that a possibly shortened name stands for. Those outside of heads and tags only count when nothing else does. */
export function findRefs<T extends { name: BStr }>(refs: readonly T[], name: BStr): T[] {
  const strong: T[] = [];
  const weak: T[] = [];
  for (const r of refs) {
    if (!LOOKUP_RULES.some((rule) => rule(name) === r.name)) continue;
    const plain = r.name.startsWith("refs/heads/") || r.name.startsWith("refs/tags/");
    if (r.name === name || plain) strong.push(r);
    else weak.push(r);
  }
  return strong.length ? strong : weak;
}

/** Those of `wanted` that the tips contain. */
function reachable(repo: Repository, tips: readonly Oid[], wanted: ReadonlySet<Oid>): Set<Oid> {
  const out = new Set<Oid>();
  const seen = new Set<Oid>(tips);
  const todo = [...seen];
  const oldest = Math.min(...[...wanted].map((x) => repo.node(x).date));
  while (todo.length && out.size < wanted.size) {
    const oid = todo.pop()!;
    if (wanted.has(oid)) out.add(oid);
    const c = repo.tryNode(oid);
    if (!c || c.date < oldest) continue;
    for (const p of c.parents) {
      if (seen.has(p)) continue;
      seen.add(p);
      todo.push(p);
    }
  }
  return out;
}
