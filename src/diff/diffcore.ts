import type { Context } from "../context.js";
import { S_IFMT } from "../platform/types.js";
import type { Repository } from "../repository.js";
import { bin, type BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { wildmatch } from "../util/wildmatch.js";
import type { WorkTree } from "../worktree/worktree.js";
import { sideId } from "./content.js";
import type { DiffOptions } from "./options.js";
import { pickaxe } from "./pickaxe.js";
import { detectRenames } from "./rename.js";
import { breakRewrites, mergeBroken } from "./rewrite.js";
import type { DiffPair, DiffSide } from "./types.js";

/** Where to read work-tree content from. */
export interface DiffContext {
  wt?: WorkTree | null;
  /** Needed only for comparisons outside a repository. */
  ctx?: Context;
}

/** Break rewrites, find renames and copies, then pick, filter and order pairs, as the options say. */
export function diffcore(pairs: DiffPair[], opts: DiffOptions, cx: DiffContext = {}): DiffPair[] {
  if (opts.relative !== null) pairs = below(pairs, opts.relative);
  if (opts.breakScore !== null) pairs = breakRewrites(pairs, opts, cx);
  if (opts.detectRename !== "none") pairs = detectRenames(pairs, opts, cx);
  if (opts.breakScore !== null) pairs = mergeBroken(pairs);
  if (opts.pickaxe) pairs = pickaxe(pairs, opts, cx);
  if (opts.orderFile !== null) pairs = ordered(pairs, opts.orderFile, opts.repo, cx);
  if (opts.rotateTo !== null || opts.skipTo !== null) pairs = rotated(pairs, opts);
  pairs = settle(pairs, opts, cx);
  if (opts.filter) pairs = filtered(pairs, opts.filter);
  opts.found.changes = pairs.length > 0;
  return pairs;
}

function below(pairs: DiffPair[], dir: BStr): DiffPair[] {
  return dir === "" ? pairs : pairs.filter((p) => p.one.path.startsWith(dir) || p.two.path.startsWith(dir));
}

/** Give every pair its final letter and drop those that do not differ. */
function settle(pairs: DiffPair[], opts: DiffOptions, cx: DiffContext): DiffPair[] {
  const out: DiffPair[] = [];
  for (const p of pairs) {
    const { one, two } = p;
    if (p.status === "U") {
      out.push(p);
      continue;
    }
    if (p.source) p.status = --p.source.uses > 0 ? "C" : "R";
    else if (one.mode === 0) p.status = "A";
    else if (two.mode === 0) p.status = "D";
    else if ((one.mode & S_IFMT) !== (two.mode & S_IFMT)) p.status = "T";
    else {
      if (one.mode === two.mode && !one.dirty && !two.dirty && sameId(one, two) && !p.rewrite) continue;
      p.status = "M";
    }
    out.push(p);
  }
  void opts;
  void cx;
  return out;
}

function sameId(a: DiffSide, b: DiffSide): boolean {
  return a.oid === b.oid && !a.worktree && !b.worktree && !a.read && !b.read;
}

function filtered(pairs: DiffPair[], f: NonNullable<DiffOptions["filter"]>): DiffPair[] {
  const letter = (p: DiffPair): string => (p.status === "M" && p.rewrite ? "B" : p.status);
  const wanted = (p: DiffPair): boolean => {
    const l = letter(p);
    const hit = (s: Set<string>): boolean => s.has(l) || (l === "B" && s.has("M"));
    if (f.include.size) return hit(f.include) && !(f.exclude.size && hit(f.exclude));
    return !hit(f.exclude);
  };
  if (f.allOrNone) return pairs.some(wanted) ? pairs : [];
  return pairs.filter(wanted);
}

const orderCache = new WeakMap<Repository, Map<BStr, BStr[]>>();

function orderPatterns(file: BStr, repo: Repository | null, cx: DiffContext): BStr[] {
  const ctx = repo?.ctx ?? cx.ctx;
  if (!ctx) return [];
  const known = repo ? orderCache.get(repo)?.get(file) : undefined;
  if (known) return known;
  let text: BStr;
  try {
    text = bin(ctx.fs.readFile(ctx.abs(file)));
  } catch {
    throw fatal(`could not read orderfile '${file}'`);
  }
  const out = text.split("\n").filter((l) => l !== "" && l[0] !== "#");
  if (repo) orderCache.set(repo, (orderCache.get(repo) ?? new Map<BStr, BStr[]>()).set(file, out));
  return out;
}

/** Position of a path in the order file: the first pattern that matches it or a directory above it. */
function ordered(pairs: DiffPair[], file: BStr, repo: Repository | null, cx: DiffContext): DiffPair[] {
  const patterns = orderPatterns(file, repo, cx);
  if (patterns.length === 0) return pairs;
  const rank = (path: BStr): number => {
    for (let i = 0; i < patterns.length; i++) {
      for (let p = path; ; ) {
        if (wildmatch(patterns[i]!, p)) return i;
        const s = p.lastIndexOf("/");
        if (s < 0) break;
        p = p.slice(0, s);
      }
    }
    return patterns.length;
  };
  return pairs
    .map((p) => ({ p, r: rank(p.two.path) }))
    .sort((a, b) => a.r - b.r)
    .map((x) => x.p);
}

function rotated(pairs: DiffPair[], opts: DiffOptions): DiffPair[] {
  if (pairs.length === 0) return pairs;
  const skip = opts.skipTo !== null;
  const to = (opts.skipTo ?? opts.rotateTo)!;
  const at = opts.rotateLoosely ? pairs.findIndex((p) => p.two.path >= to) : pairs.findIndex((p) => p.two.path === to);
  if (at < 0) {
    if (!opts.rotateLoosely) throw fatal(`No such path '${to}' in the diff`);
    return pairs;
  }
  return skip ? pairs.slice(at) : [...pairs.slice(at), ...pairs.slice(0, at)];
}

export { sideId };
