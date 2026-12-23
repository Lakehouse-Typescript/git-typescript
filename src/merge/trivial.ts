import type { Oid } from "../objects/hash.js";
import { modeStr } from "../objects/tree.js";
import { S_IFDIR, S_IFGITLINK, S_IFMT } from "../platform/types.js";
import type { Repository } from "../repository.js";
import { bin, cmp, EMPTY, type BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { blobToMerge, FileMerger, MergeFailure } from "./driver.js";
import { conflictStyle } from "./options.js";
import { plainDiff } from "./plain-diff.js";

/** The merge that `merge-tree` did before it knew renames: it reports what would change in `ours`. */

interface Version {
  mode: number;
  oid: Oid;
}
type Versions = readonly [base: Version | null, ours: Version | null, theirs: Version | null];
const same = (a: Version | null, b: Version | null): boolean => (a && b ? a.mode === b.mode && a.oid === b.oid : a === b);

export function trivialMerge(repo: Repository, trees: readonly [Oid, Oid, Oid], out: (s: BStr) => void): void {
  const merger = new FileMerger(repo);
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
      if (!same(files[1], files[2]) && !same(files[0], files[2])) report(merger, dir + name, files, out);
    }
  };
  walk("", trees);
}

const diff = (from: Uint8Array, to: Uint8Array): BStr => plainDiff(bin(from), bin(to), true);

/** The merged file; nothing when its driver fails. */
function mergeFile(merger: FileMerger, path: BStr, base: Uint8Array, ours: Uint8Array, theirs: Uint8Array): Uint8Array {
  const { repo } = merger;
  try {
    const r = merger.merge(base, ours, theirs, { path, labels: { ours: ".our", theirs: ".their" }, style: conflictStyle(repo.config) });
    if (r.status === "binary") repo.ctx.warning(`Cannot merge binary files: ${path} (.our vs. .their)`);
    return r.text;
  } catch (e) {
    if (e instanceof MergeFailure) return EMPTY;
    throw e;
  }
}

function report(merger: FileMerger, path: BStr, [base, ours, theirs]: Versions, out: (s: BStr) => void): void {
  const line = (who: BStr, v: Version | null): BStr => (v ? `  ${who.padEnd(6)} ${modeStr(v.mode)} ${v.oid} ${path}\n` : "");
  const text = (v: Version | null): Uint8Array => (v && (v.mode & S_IFMT) !== S_IFGITLINK ? blobToMerge(merger.repo, v.oid) : EMPTY);
  const change = (): void => out(diff(text(ours), text(theirs)));
  if (same(base, ours)) {
    if (!base) out(`added in remote\n${line("their", theirs)}`);
    else if (!theirs) out(`removed in remote\n${line("base", base)}${line("our", ours)}`);
    else out(`merged\n${line("result", theirs)}${line("our", ours)}`);
    change();
  } else if (!ours) out(`removed in local\n${line("base", base)}${line("their", theirs)}`);
  else if (!theirs) {
    out(`removed in remote\n${line("base", base)}${line("our", ours)}`);
    change();
  } else {
    out(`${base ? "changed" : "added"} in both\n${line("base", base)}${line("our", ours)}${line("their", theirs)}`);
    const x = text(ours);
    const module = [base, ours, theirs].some((v) => v && (v.mode & S_IFMT) === S_IFGITLINK);
    out(diff(x, module ? EMPTY : mergeFile(merger, path, text(base), x, text(theirs))));
  }
}
