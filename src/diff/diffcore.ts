import type { Config } from "../config/config.js";
import type { Context } from "../context.js";
import { S_IFMT } from "../platform/types.js";
import type { Repository } from "../repository.js";
import { shownName } from "../cli/filename.js";
import { bin, type BStr } from "../util/bytes.js";
import { fatal, strerror } from "../util/errors.js";
import { wildmatch } from "../util/wildmatch.js";
import type { Attributes } from "../worktree/attributes.js";
import type { WorkTree } from "../worktree/worktree.js";
import type { DiffOptions } from "./options.js";
import { pickaxe } from "./pickaxe.js";
import { detectRenames } from "./rename.js";
import { breakRewrites, mergeBroken } from "./rewrite.js";
import type { DiffPair, DiffSide } from "./types.js";

/** Where to read work-tree content from. */
export interface DiffContext {
  wt?: WorkTree | null;
  /** These two are needed only for comparisons outside a repository. */
  ctx?: Context;
  config?: Config;
  /** Set when paths are names that start in the directory of the user. */
  named?: Attributes;
}

/** Break rewrites, find renames and copies, then pick, filter and order pairs, as the options say. */
export function diffcore(pairs: DiffPair[], opts: DiffOptions, cx: DiffContext = {}): DiffPair[] {
  if (opts.relative !== null) pairs = below(pairs, opts.relative);
  if (opts.breakScore !== null) pairs = breakRewrites(pairs, opts, cx);
  if (opts.detectRename !== "none") pairs = detectRenames(pairs, opts, cx);
  if (opts.breakScore !== null) pairs = mergeBroken(pairs);
  if (opts.picks) pairs = pickaxe(pairs, opts, cx);
  if (opts.orderFile !== null && pairs.length) pairs = ordered(pairs, opts.orderFile, opts.repo, cx);
  pairs = settle(pairs, opts.asGiven);
  if (opts.rotateTo !== null || opts.skipTo !== null) pairs = rotated(pairs, opts);
  if (opts.filter) pairs = filtered(pairs, opts.filter);
  opts.found.changes = pairs.length > 0;
  return pairs;
}

/** For --relative: what lies below a directory. */
export function below(pairs: DiffPair[], dir: BStr): DiffPair[] {
  return dir === "" ? pairs : pairs.filter((p) => p.one.path.startsWith(dir) || p.two.path.startsWith(dir));
}

/** Give every pair its final letter and drop those that do not differ. */
function settle(pairs: DiffPair[], asGiven: boolean): DiffPair[] {
  const out: DiffPair[] = [];
  for (const p of pairs) {
    const { one, two } = p;
    if (p.status === "U" || (asGiven && !p.source)) {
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
  return out;
}

function sameId(a: DiffSide, b: DiffSide): boolean {
  return a.oid === b.oid && !a.worktree && !b.worktree && !a.read && !b.read && !a.data;
}

/** Whether --diff-filter lets this kind of change through. "B" are rewrites. */
export function allows(f: NonNullable<DiffOptions["filter"]>, letter: string): boolean {
  const hit = (s: Set<string>): boolean => s.has(letter) || (letter === "B" && s.has("M"));
  return (f.include.size === 0 || hit(f.include)) && !hit(f.exclude);
}

function filtered(pairs: DiffPair[], f: NonNullable<DiffOptions["filter"]>): DiffPair[] {
  const wanted = (p: DiffPair): boolean => allows(f, p.status === "M" && p.rewrite ? "B" : p.status);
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
  } catch (e) {
    throw fatal(`failed to read orderfile '${shownName(repo, file)}': ${strerror(e)}`);
  }
  const out = text.split("\n").filter((l) => l !== "" && l[0] !== "#");
  if (repo) orderCache.set(repo, (orderCache.get(repo) ?? new Map<BStr, BStr[]>()).set(file, out));
  return out;
}

/** Position of a path in the order file: the first pattern that matches it or a directory above it. */
function rankBy(patterns: readonly BStr[], path: BStr): number {
  for (let i = 0; i < patterns.length; i++) {
    for (let p = path; ; ) {
      if (wildmatch(patterns[i]!, p)) return i;
      const s = p.lastIndexOf("/");
      if (s < 0) break;
      p = p.slice(0, s);
    }
  }
  return patterns.length;
}
function sortedBy<T>(list: T[], patterns: readonly BStr[], pathOf: (x: T) => BStr): T[] {
  if (patterns.length === 0) return list;
  return list
    .map((x) => ({ x, r: rankBy(patterns, pathOf(x)) }))
    .sort((a, b) => a.r - b.r)
    .map((e) => e.x);
}
const ordered = (pairs: DiffPair[], file: BStr, repo: Repository | null, cx: DiffContext): DiffPair[] => sortedBy(pairs, orderPatterns(file, repo, cx), (p) => p.two.path);

/** Sort the way an order file asks for. */
export const byOrderFile = <T>(repo: Repository, file: BStr, list: T[], path: (x: T) => BStr): T[] => (list.length ? sortedBy(list, orderPatterns(file, repo, {}), path) : list);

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
