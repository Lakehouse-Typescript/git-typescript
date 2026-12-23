import { S_IFGITLINK, S_IFMT } from "../platform/types.js";
import { isNullOid, type Oid } from "../objects/hash.js";
import { splitMessage } from "../objects/commit.js";
import type { CommitNode, Repository } from "../repository.js";
import { isAncestor, walkCommits } from "../revision/graph.js";
import { outputEncoding } from "../revision/pretty.js";
import { revisions } from "../revision/parse.js";
import { openSubmoduleStore } from "../submodule/repo.js";
import { bin, type BStr } from "../util/bytes.js";
import type { Output } from "../util/io.js";
import { reencode } from "../worktree/convert.js";
import { WorkTree } from "../worktree/worktree.js";
import { diffTreeIndex, diffTrees } from "./compare.js";
import { diffcore } from "./diffcore.js";
import { shownPath } from "./names.js";
import type { DiffOptions } from "./options.js";
import { showDiff, type ShowContext } from "./output.js";
import type { Painter } from "./painter.js";
import { DIRTY_COMMITS, DIRTY_MODIFIED, DIRTY_UNTRACKED, type DiffPair, type DiffSide } from "./types.js";

/** --submodule=log and =diff: what happened inside a submodule. */

/** The commit a side stands for. A dirty work tree without a new HEAD keeps its id. */
function commitOf(s: DiffSide, cx: ShowContext): Oid {
  if (!isNullOid(s.oid) || s.mode === 0 || !s.worktree) return s.oid;
  return cx.wt?.gitlinkHead(s.path) ?? s.oid;
}

const isLink = (s: DiffSide): boolean => (s.mode & S_IFMT) === S_IFGITLINK;

export function showSubmoduleChange(p: DiffPair, opts: DiffOptions, cx: ShowContext, painter: Painter): boolean {
  const repo = opts.repo!;
  const { one, two } = p;
  const path = isLink(two) ? two.path : one.path;
  const shown = shownPath(path, opts);
  const dirty = one.dirty | two.dirty;
  if (dirty & DIRTY_UNTRACKED) painter.raw(`Submodule ${shown} contains untracked content\n`);
  if (dirty & DIRTY_MODIFIED) painter.raw(`Submodule ${shown} contains modified content\n`);
  const a = isLink(one) ? commitOf(one, cx) : repo.algo.nullOid;
  const b = isLink(two) ? commitOf(two, cx) : repo.algo.nullOid;
  let note = "";
  if (isNullOid(a)) note = "(new submodule)";
  else if (isNullOid(b)) note = "(submodule deleted)";
  const sub = openSubmoduleStore(repo, path);
  const nodeA = sub && !isNullOid(a) ? sub.tryNode(a) : null;
  const nodeB = sub && !isNullOid(b) ? sub.tryNode(b) : null;
  if (!note && !(nodeA && nodeB)) note = "(commits not present)";
  const full = opts.submodule === "diff";
  const sameCommit = a === b;
  let forward = false;
  if (!note && !sameCommit) {
    if (isAncestor(sub!, a, b)) forward = true;
    else if (isAncestor(sub!, b, a)) note = "(rewind)";
  }
  if (!sameCommit) {
    const short = (o: Oid): string => (isNullOid(o) ? o.slice(0, revisions(repo).defaultAbbrev) : revisions(sub ?? repo).abbrev(o));
    const linear = forward || note === "(rewind)";
    const open = linear || note === "";
    painter.raw(`Submodule ${shown} ${short(a)}${linear ? ".." : "..."}${short(b)}${note ? ` ${note}` : ""}${open ? ":" : ""}\n`);
  }
  if (!sub) return true;
  if (!full) {
    if (!sameCommit && nodeA && nodeB) listCommits(sub, nodeA, nodeB, painter, repo ? outputEncoding(repo) : "UTF-8");
    return true;
  }
  if ((nodeA || isNullOid(a)) && (nodeB || isNullOid(b))) showContents(sub, shown, nodeA, nodeB, dirty, opts, cx, painter);
  return true;
}

/** One line per commit that only one side has, newest first. */
function listCommits(sub: Repository, a: CommitNode, b: CommitNode, painter: Painter, encoding: BStr): void {
  const left = [...walkCommits(sub, { include: [a.oid], exclude: [b.oid], firstParent: true })].map((c) => ({ c, kind: "old" as const }));
  const right = [...walkCommits(sub, { include: [b.oid], exclude: [a.oid], firstParent: true })].map((c) => ({ c, kind: "new" as const }));
  const { colors } = painter;
  for (const { c, kind } of [...left, ...right].sort((x, y) => y.c.date - x.c.date)) {
    const { message, encoding: from } = sub.commit(c.oid);
    const { subject } = splitMessage(reencode(message, from ?? "UTF-8", encoding) ?? message);
    const set = colors[kind];
    painter.raw(`${set}  ${kind === "old" ? "<" : ">"} ${subject}${colors.reset}\n`);
  }
}

function showContents(sub: Repository, shown: BStr, a: CommitNode | null, b: CommitNode | null, dirty: number, opts: DiffOptions, cx: ShowContext, painter: Painter): void {
  const inner = opts.clone();
  const o = Object.assign(Object.create(Object.getPrototypeOf(inner) as object) as DiffOptions, inner, { repo: sub });
  o.formats = new Set(["patch"]);
  o.pathspec = null;
  o.relative = null;
  o.filter = null;
  o.recursive = true;
  o.srcPrefix = `${opts.srcPrefix}${shown}/`;
  o.dstPrefix = `${opts.dstPrefix}${shown}/`;
  o.color = painter.colors.reset === "" ? "never" : "always";
  const live = (dirty & ~DIRTY_COMMITS) !== 0 && sub.workTree !== null;
  const wt = sub.workTree === null ? null : new WorkTree(sub);
  let pairs: DiffPair[];
  const treeA = a?.tree ?? sub.algo.emptyTree;
  const treeB = b?.tree ?? sub.algo.emptyTree;
  if (dirty & DIRTY_MODIFIED && live && wt) pairs = diffTreeIndex(sub, treeA, sub.readIndex(), wt, o);
  else pairs = opts.reverse ? diffTrees(sub, treeB, treeA, o) : diffTrees(sub, treeA, treeB, o);
  // The outer output may still be waiting for moved lines to be found.
  let text = "";
  const out: Output = { write: (s) => void (text += typeof s === "string" ? s : bin(s)), flush: () => undefined, isTTY: false, fd: null };
  showDiff(diffcore(pairs, o), o, { ...cx, wt, out });
  painter.finished(text);
}
