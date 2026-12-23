import { bin, splitLines, type BStr } from "../util/bytes.js";
import { quotePath } from "../util/quote.js";
import type { Attributes } from "../worktree/attributes.js";
import type { DiffColors } from "./colors.js";
import { sideBytes } from "./content.js";
import { DriverSet } from "./driver.js";
import { quotesHigh, shownPath } from "./names.js";
import type { DiffOptions } from "./options.js";
import type { ShowContext } from "./output.js";
import { highlight } from "./painter.js";
import type { DiffPair } from "./types.js";
import { blankAtEof, checkWs, describeWs } from "./whitespace.js";
import { diffLines } from "./xdiff.js";

/** What a line looks like that a merge left in a file. */
export function conflictMarker(attributes: Attributes | null, path: BStr): RegExp {
  const size = Number(attributes?.get(path, "conflict-marker-size") ?? 7) || 7;
  return new RegExp(`^(?:<{${size}} |>{${size}} |(?:={${size}}|\\|{${size}})[\\t-\\r ])`);
}

/** --check: name the new lines with whitespace errors or conflict markers left in them. Returns whether there were any. */
export function checkPair(p: DiffPair, opts: DiffOptions, cx: ShowContext, c: DiffColors): boolean {
  const { one, two } = p;
  const { repo } = opts;
  if (two.mode === 0 || p.status === "U") return false;
  const drivers = DriverSet.of(repo, cx);
  if (drivers.isBinary(two, repo, cx)) return false;
  const rule = drivers.wsRule(repo, two.path);
  const marker = conflictMarker(drivers.attributes, two.path);
  const b = splitLines(bin(sideBytes(two, repo, cx)));
  const a = splitLines(bin(sideBytes(one, repo, cx)));
  const name = quotePath(shownPath(two.path, opts), quotesHigh(repo));
  const lead = opts.linePrefix;
  let out: BStr = "";
  for (const ch of diffLines(a, b)) {
    for (let i = ch.b; i < ch.b + ch.bLen; i++) {
      const line = b[i]!;
      if (marker.test(line)) out += `${lead}${name}:${i + 1}: leftover conflict marker\n`;
      const bad = checkWs(line, rule);
      const incomplete = bad.delete("incompleteLine");
      if (bad.size) {
        out += `${lead}${name}:${i + 1}: ${describeWs(bad)}.\n${lead}`;
        const full = line.endsWith("\n") ? line : line + "\n";
        out += c.reset === "" ? `+${full}` : `${c.new}+${c.reset}${highlight(full, rule, c.new, c)}`;
      }
      if (incomplete) out += `${name}:${i + 1}: no newline at the end of file.\n`;
    }
  }
  if (rule.blankAtEof) {
    const at = blankAtEof(a, b);
    if (at) out += `${name}:${at.now}: new blank line at EOF.\n`;
  }
  cx.out.write(out);
  return out !== "";
}
