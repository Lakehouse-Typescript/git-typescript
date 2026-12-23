import { splitIdent } from "../ident.js";
import { parseTag } from "../objects/commit.js";
import type { Oid } from "../objects/hash.js";
import { RefShortener } from "../refs/shorten.js";
import type { CommitNode, Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { wildmatch } from "../util/wildmatch.js";

/** Names for commits seen from the refs that contain them: "tags/v1.2~3^2". */

export interface NamerOptions {
  /** Tags only. */
  tags?: boolean;
  /** Patterns for the full name of a ref or for the end of it. */
  refs?: readonly BStr[];
  exclude?: readonly BStr[];
  /** With `tags`: without the leading "tags/". */
  bare?: boolean;
  /** The commits to name; the search goes no further than it must. Without it all of them get a name. */
  only?: readonly Oid[];
}

interface Tip {
  text: BStr;
  /** Added when nothing else follows, for tag objects. */
  exact: BStr;
  tag: boolean;
  date: number;
}
interface Name {
  tip: Tip;
  /** Steps through merges taken so far, "~3^2". */
  path: BStr;
  /** First parents since. */
  back: number;
  cost: number;
}

/** What going to another parent than the first one costs, compared with going back by one. */
const DETOUR = 65535;
/** Commits may be this much older than their parents. */
const SKEW = 86400;

const weight = (n: Name): number => n.cost + (n.back ? DETOUR : 0);

/** Whether `a` is the nicer name; when nothing tells them apart the first one stays. */
function nicer(a: Name, b: Name): boolean {
  if (a.tip.tag !== b.tip.tag) return a.tip.tag;
  return weight(a) !== weight(b) ? weight(a) < weight(b) : a.tip.date < b.tip.date;
}

const text = (n: Name): BStr => n.tip.text + n.path + (n.back ? `~${n.back}` : "");

export class CommitNamer {
  private readonly names = new Map<Oid, Name>();
  /** Commits that refs lead to and their parents, with a name or not. */
  private readonly near = new Set<Oid>();
  /** Everything a ref points at itself. */
  private readonly direct = new Map<Oid, BStr>();
  private readonly minDate: number;
  private readonly minGeneration: number;

  constructor(
    readonly repo: Repository,
    private readonly o: NamerOptions = {},
  ) {
    let date = Infinity;
    let generation = Infinity;
    for (const oid of o.only ?? []) {
      const c = repo.node(oid);
      if (c.generation) generation = Math.min(generation, c.generation);
      else date = Math.min(date, c.date - SKEW);
    }
    this.minDate = o.only ? date : -Infinity;
    this.minGeneration = o.only ? generation : 0;
    this.collect();
  }

  /** How a ref is called, or null when it is not wanted. */
  private label(ref: BStr, shorten: (ref: BStr) => BStr): BStr | null {
    const { tags = false, refs = [], exclude = [] } = this.o;
    if (tags && !ref.startsWith("refs/tags/")) return null;
    const match = (p: BStr): "full" | "end" | null => {
      if (wildmatch(p, ref)) return "full";
      for (let i = ref.indexOf("/"); i >= 0; i = ref.indexOf("/", i + 1)) if (wildmatch(p, ref.slice(i + 1))) return "end";
      return null;
    };
    if (exclude.some((p) => match(p) !== null)) return null;
    if (refs.length) {
      const how = refs.map(match);
      if (how.includes("end")) return shorten(ref);
      if (!how.includes("full")) return null;
    }
    if (tags && this.o.bare) return ref.slice(10);
    return ref.startsWith("refs/heads/") ? ref.slice(11) : ref.startsWith("refs/") ? ref.slice(5) : ref;
  }

  private collect(): void {
    const { repo } = this;
    const { odb } = repo;
    const short = new RefShortener(repo.refs, false);
    const tips: { commit: CommitNode; tip: Tip }[] = [];
    for (const r of repo.refs.list("refs/")) {
      if (r.oid === null) continue;
      const label = this.label(r.name, (n) => short.shorten(n));
      if (label === null) {
        this.approach(repo.peelTo(r.oid, "commit"));
        continue;
      }
      if (!this.direct.has(r.oid)) this.direct.set(r.oid, label);
      let date = Infinity;
      let oid = r.oid;
      while (odb.typeOf(oid) === "tag") {
        const t = parseTag(odb.read(oid, "tag").data, oid);
        date = (t.tagger && splitIdent(t.tagger)?.date?.time) || 0;
        oid = t.object;
      }
      if (odb.typeOf(oid) !== "commit") continue;
      const commit = repo.node(oid);
      const annotated = oid !== r.oid;
      const tag = r.name.startsWith("refs/tags/");
      tips.push({ commit, tip: { text: label, exact: annotated ? "^0" : "", tag, date: annotated ? date : commit.date } });
    }
    tips.sort((a, b) => Number(b.tip.tag) - Number(a.tip.tag) || a.tip.date - b.tip.date);
    for (const { commit, tip } of tips) this.spread(commit, { tip, path: "", back: 0, cost: 0 });
  }

  private approach(oid: Oid | null): void {
    if (this.o.only || oid === null) return;
    this.near.add(oid);
    for (const p of this.repo.node(oid).parents) this.near.add(p);
  }

  private reachable(c: CommitNode): boolean {
    return c.generation ? c.generation >= this.minGeneration || c.date >= this.minDate : c.date >= this.minDate || this.minGeneration !== Infinity;
  }

  /** Give a commit the name if it is nicer than what it has. */
  private rename(c: CommitNode, n: Name): boolean {
    const had = this.names.get(c.oid);
    if (had && !nicer(n, had)) return false;
    this.names.set(c.oid, n);
    return true;
  }

  private spread(start: CommitNode, name: Name): void {
    const { repo, names } = this;
    if (!this.reachable(start) || !this.rename(start, name)) return;
    const todo = [start];
    for (let c = todo.pop(); c; c = todo.pop()) {
      const n = names.get(c.oid)!;
      const next: CommitNode[] = [];
      c.parents.forEach((oid, i) => {
        const p = repo.node(oid);
        if (!this.reachable(p)) return;
        const step = i === 0
          ? { tip: n.tip, path: n.path, back: n.back + 1, cost: n.cost + 1 }
          : { tip: n.tip, path: `${n.path}${n.back ? `~${n.back}` : ""}^${i + 1}`, back: 0, cost: n.cost + DETOUR };
        if (this.rename(p, step)) next.push(p);
      });
      for (let i = next.length; i-- > 0; ) todo.push(next[i]!);
    }
  }

  /** The name of an object, or null. Things other than commits have one only when a ref points at them. */
  name(oid: Oid): BStr | null {
    const n = this.names.get(oid);
    if (n) return n.back || n.path !== "" ? text(n) : n.tip.text + n.tip.exact;
    return this.direct.get(oid) ?? null;
  }

  /** All commits that were found; those next to unwanted refs may have no name. */
  all(): Iterable<Oid> {
    return new Set([...this.names.keys(), ...this.near]);
  }
}
