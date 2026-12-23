import { hunkRange, makeHunks } from "../diff/hunks.js";
import { eachLine } from "../diff/patch.js";
import { diffLines } from "../diff/xdiff.js";
import { splitLines, type BStr } from "../util/bytes.js";

/** Hunks of a unified diff without a header, colors or settings. `cutAtNul` shows lines only up to a NUL byte. */
export function plainDiff(from: BStr, to: BStr, cutAtNul = false): BStr {
  const a = splitLines(from);
  const b = splitLines(to);
  const t = { a, b, changes: diffLines(a, b, {}) };
  let out = "";
  for (const h of makeHunks(a, b, t.changes, { context: 3, interHunk: 0, functionContext: false, func: null })) {
    out += hunkRange(h) + "\n";
    eachLine(t, h, (kind, i) => {
      const l = kind === "old" ? a[i]! : b[i]!;
      const nul = cutAtNul ? l.indexOf("\0") : -1;
      out += (kind === "new" ? "+" : kind === "old" ? "-" : " ") + (nul < 0 ? l : l.slice(0, nul)) + (l.endsWith("\n") ? "" : "\n\\ No newline at end of file\n");
    });
  }
  return out;
}
