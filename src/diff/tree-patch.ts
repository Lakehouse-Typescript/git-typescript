import { makeEntry, type Index } from "../index/index.js";
import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import type { Pathspec } from "../worktree/pathspec.js";
import { bin, splitLines, unbin, type BStr } from "../util/bytes.js";
import { MemoryOutput } from "../util/io.js";
import { applyHunks, type TextHunk } from "./apply-hunks.js";
import { diffTrees } from "./compare.js";
import { makeHunks } from "./hunks.js";
import { DiffOptions } from "./options.js";
import { prepareDiff, runDiff } from "./run.js";
import type { DiffPair } from "./types.js";
import { diffLines } from "./xdiff.js";

/** What changed between two trees, put onto something else. */

const isBinary = (t: BStr): boolean => t.slice(0, 8000).includes("\0");

/** All changes from one tree to another, without looking for renames. */
export function treeChanges(repo: Repository, from: Oid | null, to: Oid | null): DiffPair[] {
  const o = new DiffOptions(repo);
  o.recursive = true;
  return diffTrees(repo, from, to, o);
}

/** The same as text. */
export function treePatch(repo: Repository, from: Oid | null, to: Oid | null, o: { context: number; binary: boolean; pathspec?: Pathspec | null }): BStr {
  const d = new DiffOptions(repo);
  const out = new MemoryOutput();
  d.loadBasicConfig(repo.config);
  Object.assign(d, o, { recursive: true, output: out, color: "never" });
  d.addFormat("patch");
  const cx = prepareDiff(repo, d, []);
  runDiff(diffTrees(repo, from, to, d), d, cx);
  return out.text();
}

/** The hunks between two texts, with one line of context. */
function textHunks(before: BStr, after: BStr): TextHunk[] {
  const a = splitLines(before);
  const b = splitLines(after);
  return makeHunks(a, b, diffLines(a, b), { context: 1, interHunk: 0, functionContext: false, func: null }).map((h) => {
    const first = h.changes[0]!;
    const last = h.changes[h.changes.length - 1]!;
    return { start: h.a1 > h.a0 ? h.a0 + 1 : h.a0, newStart: h.b1 > h.b0 ? h.b0 + 1 : h.b0, before: a.slice(h.a0, h.a1), after: b.slice(h.b0, h.b1), lead: first.a - h.a0, trail: h.a1 - (last.a + last.aLen) };
  });
}

/** `text` with the change from `before` to `after`; a number names the old line where that does not fit, 0 for binary files. */
function applyChange(text: BStr, before: BStr, after: BStr): BStr | number {
  if (text === before) return after;
  if (isBinary(before) || isBinary(after)) return 0;
  const hunks = textHunks(before, after);
  const r = applyHunks(splitLines(text), hunks);
  if (typeof r !== "number") return r.join("");
  return Math.max(1, hunks[r]!.start);
}

/** Make changes in the index alone. False when one does not fit; the index is of no use then. */
export function applyToIndex(repo: Repository, ix: Index, changes: readonly DiffPair[]): boolean {
  const read = (oid: Oid): BStr => bin(repo.odb.read(oid).data);
  for (const { one, two } of changes) {
    const path = two.mode ? two.path : one.path;
    const cur = ix.get(path);
    if (!one.mode) {
      if (ix.has(path)) return false;
      ix.add(makeEntry(path, two.mode, two.oid!));
      continue;
    }
    if (!cur) return false;
    if (!two.mode) {
      if (cur.oid !== one.oid) return false;
      ix.remove(path);
      continue;
    }
    let oid: Oid = two.oid!;
    if (cur.oid !== one.oid && one.oid !== two.oid) {
      const r = applyChange(read(cur.oid), read(one.oid!), read(two.oid!));
      if (typeof r === "number") return false;
      oid = repo.odb.write("blob", unbin(r));
    } else if (one.oid === two.oid) oid = cur.oid;
    ix.add(makeEntry(path, one.mode === two.mode ? cur.mode : two.mode, oid));
  }
  return true;
}
