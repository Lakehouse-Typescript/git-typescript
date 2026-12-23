import { hunkRange, makeHunks } from "../diff/hunks.js";
import { eachLine } from "../diff/patch.js";
import { diffLines } from "../diff/xdiff.js";
import type { Oid } from "../objects/hash.js";
import { modeStr } from "../objects/tree.js";
import { S_IFDIR, S_IFGITLINK, S_IFMT } from "../platform/types.js";
import type { Repository } from "../repository.js";
import { bin, cmp, EMPTY, splitLines, type BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { isBinary } from "../worktree/convert.js";
import { blobToMerge } from "./driver.js";
import { merge3 } from "./merge3.js";

/** The merge that `merge-tree` did before it knew renames: it reports what would change in `ours`. */

interface Version {
  mode: number;
  oid: Oid;
}
type Versions = readonly [base: Version | null, ours: Version | null, theirs: Version | null];
const same = (a: Version | null, b: Version | null): boolean => (a && b ? a.mode === b.mode && a.oid === b.oid : a === b);
const CONTEXT = 3;

export function trivialMerge(repo: Repository, trees: readonly [Oid, Oid, Oid], out: (s: BStr) => void): void {
  const walk = (dir: BStr, at: readonly (Oid | null)[]): void => {
    const names = new Map<BStr, [Version | null, Version | null, Version | null]>();
    at.forEach((t, i) => {
      if (t !== null && t !== repo.algo.emptyTree && !repo.odb.has(t)) throw fatal(`unable to read tree (${t})`, "OBJECT_NOT_FOUND");
      for (const e of t === null ? [] : repo.tree(t)) {
        const l = names.get(e.name) ?? [null, null, null];
        l[i] = e;
        names.set(e.name, l);
      }
    });
    for (const [name, l] of [...names].sort((a, b) => cmp(a[0], b[0]))) {
      const isTree = (v: Version | null): boolean => v !== null && (v.mode & S_IFMT) === S_IFDIR;
      if (same(l[1], l[2]) || same(l[0], l[2])) continue;
      if (l.some(isTree)) walk(`${dir}${name}/`, l.map((v) => (isTree(v) ? v!.oid : null)));
      const files = l.map((v) => (isTree(v) ? null : v)) as unknown as Versions;
      if (!same(files[1], files[2]) && !same(files[0], files[2])) out(report(repo, dir + name, files));
    }
  };
  walk("", trees);
}

function report(repo: Repository, path: BStr, [base, ours, theirs]: Versions): BStr {
  const line = (who: BStr, v: Version | null): BStr => (v ? `  ${who.padEnd(6)} ${modeStr(v.mode)} ${v.oid} ${path}\n` : "");
  const text = (v: Version | null): Uint8Array => (v && (v.mode & S_IFMT) !== S_IFGITLINK ? blobToMerge(repo, v.oid) : EMPTY);
  if (same(base, ours)) {
    const change = (): BStr => diff(text(ours), text(theirs));
    if (!base) return `added in remote\n${line("their", theirs)}${change()}`;
    if (!theirs) return `removed in remote\n${line("base", base)}${line("our", ours)}${change()}`;
    return `merged\n${line("result", theirs)}${line("our", ours)}${change()}`;
  }
  if (!ours) return `removed in local\n${line("base", base)}${line("their", theirs)}`;
  if (!theirs) return `removed in remote\n${line("base", base)}${line("our", ours)}${diff(text(ours), EMPTY)}`;
  const [b, x, y] = [text(base), text(ours), text(theirs)];
  let merged = x;
  if ([base, ours, theirs].some((v) => v && (v.mode & S_IFMT) === S_IFGITLINK)) merged = EMPTY;
  else if ([b, x, y].some(isBinary)) repo.ctx.warning(`Cannot merge binary files: ${path} (.our vs. .their)`);
  else merged = merge3(b, x, y, { labels: { ours: ".our", theirs: ".their" } }).text;
  return `${base ? "changed" : "added"} in both\n${line("base", base)}${line("our", ours)}${line("their", theirs)}${diff(x, merged)}`;
}

/** Hunks of a plain unified diff, without a header. */
function diff(from: Uint8Array, to: Uint8Array): BStr {
  const a = splitLines(bin(from));
  const b = splitLines(bin(to));
  const t = { a, b, changes: diffLines(a, b, {}) };
  let out = "";
  for (const h of makeHunks(a, b, t.changes, { context: CONTEXT, interHunk: 0, functionContext: false, func: null })) {
    out += hunkRange(h) + "\n";
    eachLine(t, h, (kind, i) => {
      const l = kind === "old" ? a[i]! : b[i]!;
      const nul = l.indexOf("\0");
      out += (kind === "new" ? "+" : kind === "old" ? "-" : " ") + (nul < 0 ? l : l.slice(0, nul)) + (l.endsWith("\n") ? "" : "\n\\ No newline at end of file\n");
    });
  }
  return out;
}
