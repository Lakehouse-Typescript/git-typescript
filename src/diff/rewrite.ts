import { S_IFGITLINK, S_IFMT, S_IFREG } from "../platform/types.js";
import type { DiffContext } from "./diffcore.js";
import { fetchContents, sideBytes, sideId } from "./content.js";
import type { DiffOptions } from "./options.js";
import { comparePieces, cutPieces } from "./similarity.js";
import { MAX_SCORE, type DiffPair } from "./types.js";

const DEFAULT_BREAK = MAX_SCORE * 0.5;
const DEFAULT_REWRITE = MAX_SCORE * 0.6;
/** Smaller files are never taken apart. */
const MIN_SIZE = 400;

/** Split complete rewrites into a deletion and a creation, so that both halves can take part in renames. */
export function breakRewrites(pairs: DiffPair[], opts: DiffOptions, cx: DiffContext): DiffPair[] {
  const threshold = opts.breakScore || DEFAULT_BREAK;
  const rewrite = opts.rewriteScore || DEFAULT_REWRITE;
  const none = opts.repo?.algo.nullOid ?? "0".repeat(40);
  const out: DiffPair[] = [];
  fetchContents(pairs.filter(({ one, two }) => one.mode && two.mode && (one.mode & S_IFMT) === (two.mode & S_IFMT)), opts.repo);
  for (const p of pairs) {
    const { one, two } = p;
    const lost = one.mode && two.mode && one.path === two.path && !p.source ? rewritten(p, threshold, opts, cx) : null;
    if (lost === null) {
      out.push(p);
      continue;
    }
    const score = lost >= rewrite ? lost : 0;
    out.push({ one, two: { path: one.path, mode: 0, oid: none, dirty: 0 }, status: "D", score, broken: true });
    out.push({ one: { path: two.path, mode: 0, oid: none, dirty: 0 }, two, status: "A", score, broken: true });
  }
  return out;
}

/** Share of the old content that is gone, when enough changed to break the pair; otherwise null. */
function rewritten(p: DiffPair, threshold: number, opts: DiffOptions, cx: DiffContext): number | null {
  const { one, two } = p;
  const a = one.mode & S_IFMT;
  const b = two.mode & S_IFMT;
  if (a === S_IFGITLINK || b === S_IFGITLINK) return null;
  if ((a === S_IFREG) !== (b === S_IFREG)) return MAX_SCORE;
  // Without hashing files of the work tree: raw output only has an id for them when something else needed it.
  if (!one.worktree && !two.worktree && sideId(one, opts.repo, cx) === sideId(two, opts.repo, cx)) return null;
  const x = sideBytes(one, opts.repo, cx);
  const y = sideBytes(two, opts.repo, cx);
  const big = Math.max(x.length, y.length);
  if (big < MIN_SIZE || x.length === 0) return null;
  const { kept, added } = comparePieces(cutPieces(x), cutPieces(y));
  const removed = x.length - kept;
  if (removed <= 0) return null;
  if (((removed + added) * MAX_SCORE) / big < threshold) return null;
  return Math.floor((removed * MAX_SCORE) / x.length);
}

/** Undo a break. */
export function rejoin(gone: DiffPair, made: DiffPair): DiffPair {
  return { one: gone.one, two: made.two, status: "M", score: gone.score, rewrite: gone.score > 0 ? true : undefined };
}

/** Put halves back together that no rename used. */
export function mergeBroken(pairs: DiffPair[]): DiffPair[] {
  const other = new Map<string, DiffPair>();
  for (const p of pairs) if (p.broken && p.one.mode === 0) other.set(p.two.path, p);
  const gone = new Set<DiffPair>();
  const out: DiffPair[] = [];
  for (const p of pairs) {
    if (gone.has(p)) continue;
    const q = p.broken && p.two.mode === 0 ? other.get(p.one.path) : undefined;
    if (!q) {
      out.push(p);
      continue;
    }
    gone.add(q);
    out.push(rejoin(p, q));
  }
  return out;
}
