import { mergeOptions } from "../merge/options.js";
import { mergeCommits } from "../merge/ort.js";
import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { mergeBases } from "../revision/graph.js";
import { PrettyPrinter, parsePretty } from "../revision/pretty.js";
import { cmp, type BStr } from "../util/bytes.js";
import { allows } from "./diffcore.js";
import type { DiffOptions } from "./options.js";
import type { DiffPair } from "./types.js";

/** What the merge machinery said about paths. */
export type Remarks = ReadonlyMap<BStr, readonly BStr[]>;

/** Do the merge of two commits again; files in conflict hold markers. Nothing is stored. */
export function remerge(repo: Repository, ours: Oid, theirs: Oid): { tree: Oid; remarks: Remarks } {
  const name = new PrettyPrinter(repo, parsePretty(repo, "format:%h (%s)"), {});
  const o = mergeOptions(repo, { ours: name.print(ours), theirs: name.print(theirs) });
  const r = mergeCommits(repo, mergeBases(repo, ours, theirs), ours, theirs, { ...o, dryRun: true });
  const remarks = new Map<BStr, BStr[]>();
  for (const { paths, text } of r.messages) {
    if (/^(Auto-merging|Path updated|Note: Fast-forwarding|Fast-forwarding) /.test(text)) continue;
    const path = paths[0]!;
    const known = remarks.get(path);
    if (known) known.push(text);
    else remarks.set(path, [text]);
  }
  return { tree: r.tree, remarks };
}

/** Pairs as patches show them: with what was said about their paths, and with paths that have nothing else to show. */
export function withRemarks(pairs: DiffPair[], remarks: Remarks, opts: DiffOptions): DiffPair[] {
  // Shortened paths are no longer the ones the merge spoke of.
  if (opts.relative) return pairs;
  const seen = new Set<BStr>();
  for (const p of pairs) {
    const path = p.one.path;
    seen.add(path);
    const lines = remarks.get(path);
    if (lines) p.remarks = lines;
  }
  if (opts.picks || (opts.filter && !allows(opts.filter, "U"))) return pairs;
  const more: DiffPair[] = [];
  for (const [path, lines] of remarks) {
    if (seen.has(path) || !(opts.pathspec?.matches(path) ?? true)) continue;
    const none = { path, mode: 0, oid: "", dirty: 0 };
    more.push({ one: none, two: { ...none }, status: "U", score: 0, remarks: lines });
  }
  return more.length ? [...pairs, ...more].sort((a, b) => cmp(a.one.path, b.one.path)) : pairs;
}
