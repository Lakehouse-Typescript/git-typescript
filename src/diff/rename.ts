import { S_IFMT, S_IFREG } from "../platform/types.js";
import type { BStr } from "../util/bytes.js";
import { cutPieces, similarity, sizesRuleOut, type Pieces } from "./similarity.js";
import type { DiffContext } from "./diffcore.js";
import type { DiffOptions } from "./options.js";
import { fetchContents, sideBytes, sideId } from "./content.js";
import { rejoin } from "./rewrite.js";
import { MAX_SCORE, type DiffPair, type DiffSide } from "./types.js";

/** Turning deletions and additions of similar files into renames and copies. */

interface Source {
  pair: DiffPair;
  side: DiffSide;
  /** Shared with the pairs made from it. Starts at 1 when the file also stays where it is. */
  count: { uses: number };
}
interface Target {
  pair: DiffPair;
  side: DiffSide;
  from: Source | null;
  score: number;
}
interface Candidate {
  source: Source;
  target: Target;
  score: number;
  sameName: boolean;
}

const DEFAULT_SCORE = MAX_SCORE / 2;
const DEFAULT_LIMIT = 1000;
/** Most promising sources remembered for each new file. */
const CANDIDATES = 4;

export const baseName = (p: BStr): BStr => p.slice(p.lastIndexOf("/") + 1);
const sameName = (a: DiffSide, b: DiffSide): boolean => baseName(a.path) === baseName(b.path);
const isFile = (s: DiffSide): boolean => (s.mode & S_IFMT) === S_IFREG;

export function detectRenames(pairs: DiffPair[], opts: DiffOptions, cx: DiffContext): DiffPair[] {
  const copies = opts.detectRename === "copy";
  const least = opts.renameScore || DEFAULT_SCORE;
  const sources: Source[] = [];
  const targets = new Map<DiffPair, Target>();
  const isEmpty = (s: DiffSide): boolean => !s.worktree && s.oid === opts.repo?.algo.emptyBlob;
  for (const pair of pairs) {
    const { one, two } = pair;
    if (one.mode === 0 && two.mode === 0) continue;
    if (one.mode === 0) {
      if (opts.renameEmpty || !isEmpty(two)) targets.set(pair, { pair, side: two, from: null, score: 0 });
    } else if (!opts.renameEmpty && isEmpty(one)) continue;
    else if (two.mode === 0 && pair.status !== "U") sources.push({ pair, side: one, count: { uses: pair.broken && !pair.score ? 1 : 0 } });
    else if (copies) sources.push({ pair, side: one, count: { uses: 1 } });
  }
  if (targets.size === 0 || sources.length === 0) return pairs;

  const take = (t: Target, s: Source, score: number): void => {
    t.from = s;
    t.score = score;
    s.count.uses++;
  };
  matchIdentical(sources, targets.values(), copies, cx, opts, take);

  if (least < MAX_SCORE) {
    const sketches = new Map<DiffSide, Pieces>();
    const pieces = (s: DiffSide): Pieces => {
      let p = sketches.get(s);
      if (!p) sketches.set(s, (p = cutPieces(sideBytes(s, opts.repo, cx, false))));
      return p;
    };
    let fetched = !opts.repo?.partial;
    const compare = (s: Source, t: Target, min: number): number => {
      if (!isFile(s.side) || !isFile(t.side)) return 0;
      if (!fetched) {
        fetched = true;
        fetchContents([...sources, ...open()].map((x) => x.pair), opts.repo);
      }
      const a = sizeOf(s.side, opts, cx);
      const b = sizeOf(t.side, opts, cx);
      if (a !== null && b !== null && sizesRuleOut(a, b, min)) return 0;
      return similarity(pieces(s.side), pieces(t.side), min);
    };
    const open = (): Target[] => [...targets.values()].filter((t) => !t.from);
    let usable = sources;
    if (!copies && !pairs.some((p) => p.broken)) {
      const unused = (): Source[] => sources.filter((s) => s.count.uses === 0);
      matchByName(unused(), open(), Math.floor(least + (MAX_SCORE - least) / 2), compare, take);
      usable = unused();
    }
    matchSimilar(usable, open(), least, copies, opts, compare, take);
  }

  if (![...targets.values()].some((t) => t.from)) return pairs;
  const out: DiffPair[] = [];
  const unmatched = new Set<BStr>();
  for (const t of targets.values()) if (!t.from) unmatched.add(t.side.path);
  const used = new Map<DiffPair, Source>();
  for (const s of sources) used.set(s.pair, s);
  for (const pair of pairs) {
    const t = targets.get(pair);
    if (t) {
      // A rewritten file may turn out to be closest to its own past.
      if (t.from?.pair.broken && t.from.side.path === t.side.path) out.push(rejoin(t.from.pair, pair));
      // Only trees with several entries of one name get here.
      else if (t.from && t.from.side.path === t.side.path && t.from.side.mode === t.side.mode && sideId(t.from.side, opts.repo, cx) === sideId(t.side, opts.repo, cx)) continue;
      else if (t.from) out.push({ one: t.from.side, two: t.side, status: pair.status === "U" ? "U" : "R", score: t.score, source: t.from.count });
      else out.push(pair);
      continue;
    }
    if (pair.one.mode !== 0 && pair.two.mode === 0 && pair.status !== "U") {
      // The old content is accounted for when it moved, or when something else took its place.
      if (pair.broken) {
        if (!unmatched.has(pair.one.path)) continue;
        used.get(pair)!.count.uses++;
      } else if (used.get(pair) && used.get(pair)!.count.uses > 0) continue;
    }
    out.push(pair);
  }
  return out;
}

/** Size without reading the content, or null when that is not known. */
function sizeOf(s: DiffSide, opts: DiffOptions, cx: DiffContext): number | null {
  if (s.data) return s.data.length;
  if (s.worktree || s.read) return sideBytes(s, opts.repo, cx).length;
  return opts.repo?.odb.tryInfo(s.oid)?.size ?? null;
}

type Take = (t: Target, s: Source, score: number) => void;

function matchIdentical(sources: readonly Source[], targets: Iterable<Target>, copies: boolean, cx: DiffContext, opts: DiffOptions, take: Take): void {
  const byId = new Map<string, Source[]>();
  const key = (s: DiffSide): string => sideId(s, opts.repo, cx);
  for (const s of sources) {
    const k = key(s.side);
    const l = byId.get(k);
    if (l) l.push(s);
    else byId.set(k, [s]);
  }
  for (const t of targets) {
    let best: Source | null = null;
    let rank = -1;
    for (const s of byId.get(key(t.side)) ?? []) {
      if (!(isFile(s.side) && isFile(t.side)) && s.side.mode !== t.side.mode) continue;
      const fresh = s.count.uses === 0;
      if (!fresh && !copies) continue;
      const r = (fresh ? 1 : 0) + (sameName(s.side, t.side) ? 1 : 0);
      if (r > rank) {
        best = s;
        rank = r;
      }
    }
    if (best) take(t, best, MAX_SCORE);
  }
}

type Compare = (s: Source, t: Target, min: number) => number;

/** A file name that vanished in one directory and appeared in another is tried first, on its own. */
function matchByName(sources: readonly Source[], targets: readonly Target[], least: number, compare: Compare, take: Take): void {
  const unique = <T extends { side: DiffSide }>(l: readonly T[]): Map<BStr, T | null> => {
    const m = new Map<BStr, T | null>();
    for (const x of l) {
      const b = baseName(x.side.path);
      m.set(b, m.has(b) ? null : x);
    }
    return m;
  };
  const from = unique(sources);
  const to = unique(targets);
  for (const [name, s] of from) {
    const t = to.get(name);
    if (!s || !t) continue;
    const score = compare(s, t, least);
    if (score >= least) take(t, s, score);
  }
}

function better(a: Candidate, b: Candidate): number {
  return a.score - b.score || Number(a.sameName) - Number(b.sameName);
}

function matchSimilar(sources: readonly Source[], targets: readonly Target[], least: number, copies: boolean, opts: DiffOptions, compare: Compare, take: Take): void {
  if (sources.length === 0 || targets.length === 0) return;
  const limit = opts.renameLimit < 0 ? DEFAULT_LIMIT : opts.renameLimit;
  const tooMany = (n: number): boolean => limit > 0 && n * targets.length > limit * limit;
  if (tooMany(sources.length)) {
    const needed = Math.max(sources.length, targets.length);
    opts.found.limitNeeded = Math.max(opts.found.limitNeeded ?? 0, needed);
    if (!copies || !opts.copiesHarder) return;
    sources = sources.filter((s) => !s.pair.unmodified);
    if (tooMany(sources.length)) return;
    opts.found.fewerCopies = true;
  }
  const all: Candidate[] = [];
  for (const target of targets) {
    const best: Candidate[] = [];
    for (const source of sources) {
      // Poor matches take a place too, which decides the order of equally good ones.
      const score = compare(source, target, least);
      const c: Candidate = { source, target, score, sameName: sameName(source.side, target.side) };
      if (best.length < CANDIDATES) {
        best.push(c);
        continue;
      }
      let worst = 0;
      for (let i = 1; i < best.length; i++) if (better(best[i]!, best[worst]!) < 0) worst = i;
      if (better(c, best[worst]!) > 0) best[worst] = c;
    }
    for (const c of best) if (c.score >= least) all.push(c);
  }
  all.sort((a, b) => better(b, a));
  for (const reuse of copies ? [false, true] : [false]) {
    for (const c of all) {
      if (c.target.from || (!reuse && c.source.count.uses > 0)) continue;
      take(c.target, c.source, c.score);
    }
  }
}
