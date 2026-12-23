import { bin, type BStr } from "../util/bytes.js";
import { quotePath } from "../util/quote.js";
import type { DiffColors } from "./colors.js";
import { sideBytes } from "./content.js";
import { DriverSet } from "./driver.js";
import { quotesHigh, shownPath } from "./names.js";
import type { DiffOptions } from "./options.js";
import type { ShowContext } from "./output.js";
import { highlight } from "./painter.js";
import { compareText } from "./text.js";
import type { DiffPair } from "./types.js";
import { blankAtEof, checkWs, describeWs } from "./whitespace.js";

/** --check: name the new lines with whitespace errors or conflict markers left in them. Returns whether there were any. */
export function checkPair(p: DiffPair, opts: DiffOptions, cx: ShowContext, c: DiffColors): boolean {
  const { one, two } = p;
  const { repo } = opts;
  if (two.mode === 0 || p.status === "U") return false;
  const drivers = DriverSet.of(repo, cx);
  if (drivers.isBinary(two, repo, cx)) return false;
  const rule = drivers.wsRule(repo, two.path);
  const size = Number(drivers.attributes?.get(two.path, "conflict-marker-size") ?? 7) || 7;
  const marker = new RegExp(`^(?:<{${size}} |>{${size}} |(?:={${size}}|\\|{${size}})[\\t-\\r ])`);
  const t = compareText(bin(sideBytes(one, repo, cx)), bin(sideBytes(two, repo, cx)), opts, null);
  const name = quotePath(shownPath(two.path, opts), quotesHigh(repo));
  const lead = opts.linePrefix;
  let out: BStr = "";
  for (const ch of t.changes) {
    for (let i = ch.b; i < ch.b + ch.bLen; i++) {
      const line = t.b[i]!;
      if (marker.test(line)) out += `${lead}${name}:${i + 1}: leftover conflict marker\n`;
      const bad = checkWs(line, rule);
      if (bad.size === 0) continue;
      out += `${lead}${name}:${i + 1}: ${describeWs(bad)}.\n${lead}`;
      const full = line.endsWith("\n") ? line : line + "\n";
      out += c.reset === "" ? `+${full}` : `${c.new}+${c.reset}${highlight(full, rule, c.new, c)}`;
    }
  }
  if (rule.blankAtEof) {
    const at = blankAtEof(t.a, t.b);
    if (at) out += `${lead}${name}:${at}: new blank line at EOF.\n`;
  }
  cx.out.write(out);
  return out !== "";
}
