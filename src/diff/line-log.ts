import type { Oid } from "../objects/hash.js";
import type { TreeEntry } from "../objects/tree.js";
import { S_IFDIR, S_IFMT } from "../platform/types.js";
import type { CommitNode, Repository } from "../repository.js";
import { bin, splitLines, type BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { usesUtf8 } from "../util/regex.js";
import { normalize } from "../worktree/pathspec.js";
import { pathArgument } from "../worktree/arguments.js";
import { diffTrees, side } from "./compare.js";
import { diffcore, type DiffContext } from "./diffcore.js";
import { DriverSet } from "./driver.js";
import type { DiffOptions } from "./options.js";
import { joinRanges, LineRangeReader, splitLineArgument, type LineRange } from "./line-range.js";
import type { DiffPair } from "./types.js";
import { diffLines, type Change } from "./xdiff.js";

/** Follows lines of files back through history, for `log -L`. */

interface TrackedFile {
  path: BStr;
  /** None are left of a file that came into being later. */
  ranges: readonly LineRange[];
}
/** In the order they are shown: by name, but a file that had another name before keeps its place. The first with a name stands for it. */
type Files = readonly TrackedFile[];

/** What a commit did to the lines that are followed. */
export interface LineChange {
  /** Parents to go on with. */
  parents: readonly Oid[];
  touched: boolean;
}

export class LineLog {
  private readonly files = new Map<Oid, Files>();
  private readonly pairs = new Map<Oid, DiffPair[]>();
  private readonly search: DiffOptions;
  private readonly reverse: boolean;

  constructor(
    private readonly repo: Repository,
    opts: DiffOptions,
    private readonly cx: DiffContext,
    /** `alone`: only commits that were named are shown, as if they had no parents. */
    private readonly o: { firstParent: boolean; alone: boolean },
  ) {
    const all = (this.search = opts.clone());
    all.pathspec = all.filter = all.orderFile = all.rotateTo = all.skipTo = null;
    this.reverse = opts.reverse;
    all.reverse = false;
    all.pickaxe = { ...all.pickaxe, needle: null, touches: null, objects: [] };
  }

  /** Find the lines of the -L options in the commit to begin with. */
  start(commit: Oid, args: readonly BStr[]): void {
    const { repo } = this;
    const wanted = new Map<BStr, { lines: BStr[]; reader: LineRangeReader; ranges: LineRange[]; anchor: number }>();
    const { tree } = repo.node(commit);
    for (const arg of args) {
      const bad = (): Error => fatal(`-L argument not 'start,end:file' or ':funcname:file': ${arg}`);
      const parts = splitLineArgument(arg);
      if (!parts) throw bad();
      const path = repo.workTree === null ? (normalize(parts.path) ?? parts.path) : pathArgument(repo, parts.path);
      let f = wanted.get(path);
      if (!f) {
        const e = repo.treeEntry(tree, path);
        if (!e) throw fatal(`There is no path ${path} in the commit`);
        if ((e.mode & S_IFMT) === S_IFDIR) throw fatal(`Cannot read blob ${e.oid}`);
        const lines = this.lines(e.oid);
        f = { lines, reader: new LineRangeReader(lines, DriverSet.of(repo, this.cx).forPath(path).func, usesUtf8(repo.ctx.env)), ranges: [], anchor: 1 };
        wanted.set(path, f);
      }
      const r = f.reader.read(parts.spec, f.anchor);
      if (!r) throw bad();
      if (r.from >= f.lines.length) throw fatal(`file ${path} has only ${f.lines.length} lines`);
      f.ranges.push(r);
      f.anchor = r.to + 1;
    }
    const paths = [...wanted.keys()].sort();
    this.files.set(commit, paths.map((path) => ({ path, ranges: joinRanges(wanted.get(path)!.ranges) })));
  }

  /** Has to be called for children before their parents. */
  visit(c: CommitNode): LineChange {
    const files = this.files.get(c.oid) ?? [];
    if (this.o.alone && c.parents.length > 1) return { parents: c.parents, touched: true };
    const parents = this.o.alone ? [] : this.o.firstParent ? c.parents.slice(0, 1) : c.parents;
    if (!parents.length) {
      const { pairs } = this.trace(files, null, c.tree);
      this.pairs.set(c.oid, pairs);
      return { parents: c.parents, touched: pairs.length > 0 };
    }
    const steps = parents.map((p) => ({ p, ...this.trace(files, this.repo.node(p).tree, c.tree) }));
    const same = steps.find((s) => !s.pairs.length);
    for (const { p, before } of same ? [same] : steps) this.give(p, before);
    if (same) return { parents: parents.length > 1 ? [same.p] : c.parents, touched: false };
    if (c.parents.length === 1) this.pairs.set(c.oid, steps[0]!.pairs);
    return { parents: c.parents, touched: true };
  }

  /** The changes to show for a commit; none for merges. */
  changes(commit: Oid): DiffPair[] {
    const pairs = this.pairs.get(commit) ?? [];
    return this.reverse ? pairs.map((p) => ({ ...p, one: p.two, two: p.one })) : pairs;
  }

  private give(parent: Oid, files: Files): void {
    const known = this.files.get(parent);
    this.files.set(parent, known ? union(known, files) : files);
  }

  private lines(oid: Oid): BStr[] {
    return splitLines(bin(this.repo.odb.read(oid).data));
  }

  /** Where the lines were before, and the files in which they changed. */
  private trace(files: Files, from: Oid | null, to: Oid): { before: Files; pairs: DiffPair[] } {
    const pairs: DiffPair[] = [];
    const seen = new Set<BStr>();
    let found: DiffPair[] | null = null;
    // Among new files, only those that are followed can have been something else.
    const renames = (): DiffPair[] => (found ??= this.renames(from!, to, new Set(files.map((f) => f.path))));
    const before = files.map((f): TrackedFile => {
      const { path, ranges } = f;
      const first = !seen.has(path);
      seen.add(path);
      if (!first || !ranges.length) return f;
      const pair = this.origin(path, from, to, renames);
      if (!pair) return f;
      const { one, two } = pair;
      if (one.mode === 0) {
        pairs.push({ ...pair, lines: ranges });
        return { path, ranges: [] };
      }
      const t = one.oid === two.oid ? { touched: false, ranges } : mapBack(ranges, diffLines(this.lines(one.oid), this.lines(two.oid), { indentHeuristic: false }));
      if (t.touched) pairs.push({ ...pair, lines: ranges });
      return { path: one.path, ranges: t.ranges };
    });
    return { before, pairs };
  }

  /** The file with what it was made from; null when it did not change. */
  private origin(path: BStr, from: Oid | null, to: Oid, renames: () => readonly DiffPair[]): DiffPair | null {
    const { repo, search } = this;
    if (search.relative !== null && !path.startsWith(search.relative)) return null;
    const { old, now } = this.versions(path, from, to);
    if (!now || old?.oid === now.oid) return null;
    const two = side(path, now.mode, now.oid);
    if (old && search.breakScore === null && (old.mode & S_IFMT) !== S_IFDIR) return { one: side(path, old.mode, old.oid), two, status: "M", score: 0 };
    if (from !== null && (search.detectRename !== "none" || search.breakScore !== null)) {
      const pair = renames().find((p) => p.two.path === path && p.two.mode !== 0);
      if (!pair) return null;
      // The names tell enough: it is shown as a modification.
      if (pair.one.mode !== 0) return { one: pair.one, two: pair.two, status: "M", score: 0 };
    }
    return { one: side(path, 0, repo.algo.nullOid), two, status: "A", score: 0 };
  }

  /** What two trees have at a path; looks no further than the first directory that is the same. */
  private versions(path: BStr, from: Oid | null, to: Oid): { old: TreeEntry | null; now: TreeEntry | null } {
    const { repo } = this;
    const parts = path.split("/");
    let [a, b]: (Oid | null)[] = [from, to];
    for (let i = 0; ; i++) {
      const at = (tree: Oid | null): TreeEntry | null => (tree === null ? null : (repo.tree(tree).find((e) => e.name === parts[i]) ?? null));
      const [old, now] = [at(a), at(b)];
      if (i === parts.length - 1 || old?.oid === now?.oid) return { old, now };
      const inside = (e: TreeEntry | null): Oid | null => (e && (e.mode & S_IFMT) === S_IFDIR ? e.oid : null);
      [a, b] = [inside(old), inside(now)];
    }
  }

  private renames(from: Oid, to: Oid, followed: ReadonlySet<BStr>): DiffPair[] {
    const { search } = this;
    const pairs = diffTrees(this.repo, from, to, search).filter((p) => p.one.mode !== 0 || followed.has(p.two.path));
    return diffcore(pairs, search, this.cx);
  }
}

function union(a: Files, b: Files): Files {
  const out: TrackedFile[] = [];
  for (let i = 0, j = 0; i < a.length || j < b.length; ) {
    const [x, y] = [a[i], b[j]];
    if (x && y && x.path === y.path) {
      out.push({ path: x.path, ranges: joinRanges([...x.ranges, ...y.ranges]) });
      i++;
      j++;
    } else if (x && (!y || x.path < y.path)) out.push(a[i++]!);
    else out.push(b[j++]!);
  }
  return out;
}

/** Lines of the new text in the old one. Whoever touches a change gets all that it replaced. */
function mapBack(ranges: readonly LineRange[], changes: readonly Change[]): { touched: boolean; ranges: LineRange[] } {
  const out: LineRange[] = [];
  let touched = false;
  let i = 0;
  // Difference between old and new line numbers after the changes passed so far.
  let shift = 0;
  for (const r of ranges) {
    let at = r.from;
    while (i < changes.length && end(changes[i]!) <= r.from) shift = offset(changes[i++]!);
    for (; i < changes.length && changes[i]!.b < r.to; i++) {
      const c = changes[i]!;
      touched = true;
      if (at < c.b) out.push({ from: at + shift, to: c.b + shift });
      out.push({ from: c.a, to: c.a + c.aLen });
      at = Math.max(at, end(c));
      shift = offset(c);
      if (end(c) > r.to) break;
    }
    if (at < r.to) out.push({ from: at + shift, to: r.to + shift });
  }
  return { touched, ranges: joinRanges(out) };
}
const end = (c: Change): number => c.b + c.bLen;
const offset = (c: Change): number => c.a + c.aLen - end(c);
