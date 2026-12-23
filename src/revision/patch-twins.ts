import { diffTrees } from "../diff/compare.js";
import { DiffOptions } from "../diff/options.js";
import type { DiffPair } from "../diff/types.js";
import { diffLines } from "../diff/xdiff.js";
import type { Oid } from "../objects/hash.js";
import { MODE_GITLINK } from "../objects/tree.js";
import type { CommitNode, Repository } from "../repository.js";
import { bin, type BStr } from "../util/bytes.js";
import type { Pathspec } from "../worktree/pathspec.js";

/** Finds commits that make the same change, whatever the lines are numbered. */
export class PatchKeys {
  private readonly opts: DiffOptions;
  constructor(
    readonly repo: Repository,
    paths: Pathspec | null = null,
  ) {
    this.opts = new DiffOptions(repo);
    this.opts.recursive = true;
    if (paths && !paths.empty) this.opts.pathspec = paths;
  }

  pairs(c: CommitNode): DiffPair[] {
    const p = c.parents[0];
    return diffTrees(this.repo, p === undefined ? null : this.repo.node(p).tree, c.tree, this.opts);
  }

  /** Which files change and how, without looking inside. */
  outline(pairs: readonly DiffPair[]): BStr {
    return pairs.map((p) => `${p.one.mode} ${p.two.mode} ${p.two.path}\0`).join("");
  }

  /** The whole change, without line numbers. */
  content(pairs: readonly DiffPair[]): BStr {
    let out = "";
    for (const p of pairs) {
      out += `${p.one.mode} ${p.two.mode} ${p.two.path}\0`;
      const a = this.text(p.one.oid, p.one.mode);
      const b = this.text(p.two.oid, p.two.mode);
      if (isBinary(a) || isBinary(b)) out += `${p.one.oid} ${p.two.oid}\0`;
      else out += hunks(a, b) + "\0";
    }
    return out;
  }
  private text(oid: Oid | null, mode: number): BStr {
    if (oid === null || mode === 0 || oid === this.repo.algo.nullOid) return "";
    if ((mode & 0o170000) === 0o160000) return `Subproject commit ${oid}\n`;
    return bin(this.repo.odb.read(oid, "blob").data);
  }
}

const isBinary = (s: BStr): boolean => {
  const n = s.indexOf("\0");
  return n >= 0 && n < 8000;
};
const lines = (s: BStr): BStr[] => (s === "" ? [] : s.split(/(?<=\n)/));

/** Changed lines with three lines around them, spaces taken out. */
function hunks(x: BStr, y: BStr): BStr {
  const a = lines(x);
  const b = lines(y);
  let out = "";
  let shown = 0;
  const add = (sign: string, l: BStr): void => {
    out += sign + l.replace(/[ \t\n\r\f\v]+/g, "") + "\n";
  };
  const context = (from: number, to: number): void => {
    for (let i = Math.max(from, shown); i < Math.min(to, a.length); i++) add(" ", a[i]!);
    shown = Math.max(shown, to);
  };
  let last = -1;
  for (const c of diffLines(a, b)) {
    if (last >= 0) context(last, Math.min(last + 3, c.a));
    context(c.a - 3 < 0 ? 0 : c.a - 3, c.a);
    for (let i = 0; i < c.aLen; i++) add("-", a[c.a + i]!);
    for (let i = 0; i < c.bLen; i++) add("+", b[c.b + i]!);
    last = c.a + c.aLen;
    shown = last;
  }
  if (last >= 0) context(last, last + 3);
  return out;
}

const blobs = (p: DiffPair): Oid[] => [p.one, p.two].flatMap((f) => (f.oid !== null && f.mode !== 0 && f.mode !== MODE_GITLINK ? [f.oid] : []));

/** Commits of either list whose change is also in the other one. */
export function patchTwins(repo: Repository, left: readonly CommitNode[], right: readonly CommitNode[], paths: Pathspec): Set<Oid> {
  const keys = new PatchKeys(repo, paths);
  const found = new Set<Oid>();
  const [few, many] = left.length <= right.length ? [left, right] : [right, left];
  type Patch = { c: CommitNode; pairs: DiffPair[]; content?: BStr };
  const byOutline = new Map<BStr, Patch[]>();
  for (const c of few) {
    const pairs = keys.pairs(c);
    const k = keys.outline(pairs);
    const l = byOutline.get(k);
    if (l) l.push({ c, pairs });
    else byOutline.set(k, [{ c, pairs }]);
  }
  const alike: { c: CommitNode; pairs: DiffPair[]; same: Patch[] }[] = [];
  for (const c of many) {
    const pairs = keys.pairs(c);
    const same = byOutline.get(keys.outline(pairs));
    if (same) alike.push({ c, pairs, same });
  }
  if (repo.partial) repo.prefetch(alike.flatMap((x) => [x.pairs, ...x.same.map((s) => s.pairs)].flat()).flatMap(blobs));
  for (const { c, pairs, same } of alike) {
    const content = keys.content(pairs);
    for (const s of same) {
      if ((s.content ??= keys.content(s.pairs)) !== content) continue;
      found.add(s.c.oid);
      found.add(c.oid);
    }
  }
  return found;
}
