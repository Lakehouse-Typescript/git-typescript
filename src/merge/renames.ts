import type { Oid } from "../objects/hash.js";
import { S_IFMT, S_IFREG } from "../platform/types.js";
import type { Repository } from "../repository.js";
import { cutPieces, similarity, sizesRuleOut, type Pieces } from "../diff/similarity.js";
import { MAX_SCORE } from "../diff/types.js";
import { cmp, type BStr } from "../util/bytes.js";

/** Finding out where files and whole directories went between the merge base and one side. */

export interface FileVersion {
  mode: number;
  oid: Oid;
}
export interface MovedFile extends FileVersion {
  path: BStr;
}
/** Why it matters where a file went: its content has to follow, or it shows where its directory went. */
export type Need = "content" | "location" | "none";

export interface RenameSearch {
  sources: readonly MovedFile[];
  targets: readonly MovedFile[];
  need: (path: BStr) => Need;
  /** Directories whose new place matters. */
  wanted: ReadonlySet<BStr>;
  /** Least similarity, out of MAX_SCORE. */
  score: number;
  limit: number;
  /** Renames known before, target path to source path. Neither is among the files to look at. */
  known: ReadonlyMap<BStr, BStr>;
}
export interface RenameResult {
  /** Target path to source path. */
  found: Map<BStr, BStr>;
  /** Files compared with everything that is new, and with no match. */
  unmatched: BStr[];
  /** Limit that would have allowed a full search, or 0. */
  limitNeeded: number;
}

/** What a merge learned about the renames of one side, for the next merge of a series. */
export interface KnownRenames {
  side: 1 | 2;
  /** Where each file went; null when nothing matched. */
  to: Map<BStr, BStr | null>;
  /** Directories whose new place is settled. */
  placed: Set<BStr>;
}

const CANDIDATES = 4;
const KEPT_PIECES = 5000;
export const baseOf = (p: BStr): BStr => p.slice(p.lastIndexOf("/") + 1);
/** Directory holding a path, "" for the top. */
export const dirOf = (p: BStr): BStr => p.slice(0, Math.max(p.lastIndexOf("/"), 0));
/** All directories around a path, innermost first. */
function ancestors(path: BStr): BStr[] {
  const out: BStr[] = [];
  for (let d = dirOf(path); d !== ""; d = dirOf(d)) out.push(d);
  return out;
}
const isFile = (v: FileVersion): boolean => (v.mode & S_IFMT) === S_IFREG;

export class RenameFinder {
  private readonly pieces = new Map<Oid, Pieces>();
  constructor(private readonly repo: Repository) {}

  private cut(oid: Oid): Pieces {
    let p = this.pieces.get(oid);
    if (!p) {
      if (this.pieces.size >= KEPT_PIECES) this.pieces.clear();
      this.pieces.set(oid, (p = cutPieces(this.repo.blob(oid))));
    }
    return p;
  }
  private compare(a: FileVersion, b: FileVersion, least: number): number {
    if (!isFile(a) || !isFile(b)) return 0;
    const sa = this.repo.odb.info(a.oid).size;
    const sb = this.repo.odb.info(b.oid).size;
    return sizesRuleOut(sa, sb, least) ? 0 : similarity(this.cut(a.oid), this.cut(b.oid), least);
  }

  search(s: RenameSearch): RenameResult {
    if (!s.sources.some((f) => s.need(f.path) !== "none")) return { found: new Map(s.known), unmatched: [], limitNeeded: 0 };
    return this.repo.ctx.trace.region("diff", "diffcore_rename", () => this.look(s));
  }

  private look(s: RenameSearch): RenameResult {
    const found = new Map(s.known);
    const used = new Set<BStr>();
    const take = (t: MovedFile, f: MovedFile): void => {
      found.set(t.path, f.path);
      used.add(f.path);
    };
    const left = (): { sources: MovedFile[]; targets: MovedFile[] } => ({
      sources: s.sources.filter((f) => !used.has(f.path) && s.need(f.path) !== "none"),
      targets: s.targets.filter((t) => !found.has(t.path)),
    });
    this.identical(s, used, take);
    if (s.score >= MAX_SCORE) return { found, unmatched: left().sources.map((f) => f.path), limitNeeded: 0 };
    const now = left();
    this.sameName(now.sources, now.targets, found, Math.floor(s.score + (MAX_SCORE - s.score) / 2), take);
    const { targets, sources: rest } = left();
    const sources = rest.filter((f) => s.need(f.path) === "content");
    if (s.wanted.size) {
      // Other files only count while they can still change where a directory went.
      const missing = new Map<BStr, number>();
      for (const f of rest) for (const d of ancestors(f.path)) if (s.wanted.has(d)) missing.set(d, (missing.get(d) ?? 0) + 1);
      const known = new DirectoryRenames([...found].map(([t, f]) => [f, t] as const), (d) => missing.has(d));
      const open = new Set([...missing].filter(([d, n]) => known.margin(d) <= n).map(([d]) => d));
      sources.push(...rest.filter((f) => s.need(f.path) === "location" && ancestors(f.path).some((d) => open.has(d))));
      sources.sort((a, b) => cmp(a.path, b.path));
    }
    if (s.limit > 0 && sources.length * targets.length > s.limit * s.limit) return { found, unmatched: [], limitNeeded: Math.max(sources.length, targets.length) };
    this.similar(sources, targets, s.score, take);
    return { found, unmatched: sources.filter((f) => !used.has(f.path)).map((f) => f.path), limitNeeded: 0 };
  }

  private identical(s: RenameSearch, used: Set<BStr>, take: (t: MovedFile, f: MovedFile) => void): void {
    const byId = new Map<Oid, MovedFile[]>();
    for (const f of s.sources) {
      const l = byId.get(f.oid);
      if (l) l.push(f);
      else byId.set(f.oid, [f]);
    }
    for (const t of s.targets) {
      let best: MovedFile | null = null;
      for (const f of byId.get(t.oid) ?? []) {
        if (used.has(f.path) || (!(isFile(f) && isFile(t)) && f.mode !== t.mode)) continue;
        if (baseOf(f.path) === baseOf(t.path)) {
          best = f;
          break;
        }
        best ??= f;
      }
      if (best) take(t, best);
    }
  }

  /**
   * A name that vanished in one directory and appeared in another. When there
   * are several, the directory where most of the unchanged files went decides.
   */
  private sameName(sources: readonly MovedFile[], targets: readonly MovedFile[], found: ReadonlyMap<BStr, BStr>, least: number, take: (t: MovedFile, f: MovedFile) => void): void {
    const unique = (l: readonly MovedFile[]): Map<BStr, MovedFile | null> => {
      const m = new Map<BStr, MovedFile | null>();
      for (const x of l) m.set(baseOf(x.path), m.has(baseOf(x.path)) ? null : x);
      return m;
    };
    const to = unique(targets);
    const byPath = new Map(targets.map((t) => [t.path, t]));
    let moved: DirectoryRenames | null = null;
    const guess = (path: BStr): MovedFile | undefined => {
      moved ??= new DirectoryRenames([...found].map(([t, f]) => [f, t] as const), () => true);
      const dir = moved.to.get(dirOf(path));
      return dir === undefined ? undefined : byPath.get(dir === "" ? baseOf(path) : `${dir}/${baseOf(path)}`);
    };
    const pairs: [MovedFile, MovedFile][] = [];
    const once = unique(sources);
    for (const f of sources) {
      const name = baseOf(f.path);
      const t = (once.get(name) && to.get(name)) ?? guess(f.path);
      if (t) pairs.push([f, t]);
    }
    this.fetch(pairs.flat());
    for (const [f, t] of pairs) if (!found.has(t.path) && this.compare(f, t, least) >= least) take(t, f);
  }

  /** In a partial clone, get the contents about to be compared at once. */
  private fetch(files: readonly MovedFile[]): void {
    if (this.repo.partial) this.repo.prefetch(files.map((f) => f.oid));
  }

  private similar(sources: readonly MovedFile[], targets: readonly MovedFile[], least: number, take: (t: MovedFile, f: MovedFile) => void): void {
    type Candidate = { f: MovedFile; t: MovedFile; score: number; name: number };
    const better = (a: Candidate, b: Candidate): number => a.score - b.score || a.name - b.name;
    const all: Candidate[] = [];
    if (sources.length && targets.length) this.fetch([...sources, ...targets]);
    for (const t of targets) {
      const best: Candidate[] = [];
      for (const f of sources) {
        const score = this.compare(f, t, least);
        if (score < least) continue;
        const c = { f, t, score, name: baseOf(f.path) === baseOf(t.path) ? 1 : 0 };
        if (best.length < CANDIDATES) {
          best.push(c);
          continue;
        }
        let worst = 0;
        for (let i = 1; i < best.length; i++) if (better(best[i]!, best[worst]!) < 0) worst = i;
        if (better(c, best[worst]!) > 0) best[worst] = c;
      }
      all.push(...best);
    }
    all.sort((a, b) => better(b, a));
    const doneT = new Set<MovedFile>();
    const doneF = new Set<MovedFile>();
    for (const c of all) {
      if (doneT.has(c.t) || doneF.has(c.f)) continue;
      doneT.add(c.t);
      doneF.add(c.f);
      take(c.t, c.f);
    }
  }
}

/** Where the directories removed on one side went. */
export class DirectoryRenames {
  private readonly counts = new Map<BStr, Map<BStr, number>>();
  readonly to = new Map<BStr, BStr>();
  /** Directories without a clear destination. */
  readonly split: BStr[] = [];

  /** `gone`: directories of the base that this side no longer has. */
  constructor(renames: Iterable<readonly [from: BStr, to: BStr]>, gone: (dir: BStr) => boolean) {
    for (const [from, to] of renames) this.count(from, to, gone);
    for (const [dir, m] of this.counts) {
      let best: BStr | null = null;
      let most = 0;
      let tied = false;
      for (const [to, n] of m) {
        if (n > most) {
          best = to;
          most = n;
          tied = false;
        } else if (n === most) tied = true;
      }
      if (tied) this.split.push(dir);
      else if (best !== null) this.to.set(dir, best);
    }
  }

  /** a/b/f moving to c/b/f says that a/b went to c/b, and that a went to c. */
  private count(from: BStr, to: BStr, gone: (dir: BStr) => boolean): void {
    let a = from;
    let b = to;
    for (;;) {
      a = dirOf(a);
      b = dirOf(b);
      if (a === "" || a === b) return;
      if (gone(a)) {
        let m = this.counts.get(a);
        if (!m) this.counts.set(a, (m = new Map()));
        m.set(b, (m.get(b) ?? 0) + 1);
      }
      if (b === "" || baseOf(a) !== baseOf(b)) return;
    }
  }

  /** How many more files went to the first choice for a directory than to the second. */
  margin(dir: BStr): number {
    const [first = 0, second = 0] = [...(this.counts.get(dir)?.values() ?? [])].sort((a, b) => b - a);
    return first - second;
  }

  /** The innermost renamed directory around a path. */
  covering(path: BStr): BStr | null {
    for (let d = dirOf(path); d !== ""; d = dirOf(d)) if (this.to.has(d)) return d;
    return null;
  }
  /** Path inside the new directory. */
  apply(path: BStr, dir: BStr): BStr {
    const to = this.to.get(dir)!;
    return to === "" ? path.slice(dir.length + 1) : to + path.slice(dir.length);
  }
}
