import type { Output } from "../util/io.js";
import type { BStr } from "../util/bytes.js";
import { modeStr } from "../objects/tree.js";
import { quotePath } from "../util/quote.js";
import { checkPair } from "./check.js";
import { diffColors } from "./colors.js";
import { fetchContents } from "./content.js";
import type { DiffContext } from "./diffcore.js";
import { DriverSet, type FuncMatcher } from "./driver.js";
import { externalFor } from "./external.js";
import { markMoved } from "./moved.js";
import { quotesHigh, shownPath } from "./names.js";
import type { DiffOptions } from "./options.js";
import { Painter } from "./painter.js";
import { rawId, showPatch } from "./patch.js";
import { diffStat, shortStat, showDirstat, showNumstat, showStat, showSummary, type FileStat } from "./stat.js";
import type { DiffPair, DiffSide } from "./types.js";

export { diffStat, statSummary, type FileStat } from "./stat.js";

export interface ShowContext extends DiffContext {
  out: Output;
  /** What patches show instead of the pairs given; see `withRemarks`. */
  patches?: DiffPair[] | undefined;
  /** Stands between other formats and the patch. */
  patchLead?: BStr;
  /** What is compared are patches themselves. */
  nested?: { dual: boolean; func: FuncMatcher };
}

const NOWHERE: Output = { write: () => undefined, flush: () => undefined, isTTY: false, fd: null };

/** Print pairs that went through `diffcore`, in every format the options ask for. */
export function showDiff(pairs: DiffPair[], opts: DiffOptions, cx: ShowContext): void {
  const { found } = opts;
  found.changes = false;
  const patches = (opts.has("patch") && cx.patches) || pairs;
  if (patches.length === 0) return;
  if (opts.repo?.partial && ["patch", "stat", "numstat", "shortstat", "dirstat", "check"].some((f) => opts.formats.has(f as "patch"))) fetchContents(patches, opts.repo);
  const color = opts.useColor(cx.out);
  const colors = diffColors(opts.config, color);
  const out = cx.out;
  const lead = opts.linePrefix;
  const total = pairs.length;
  /** Some changes may turn out not to count, so ids are not enough to tell. */
  const selective = opts.forgives;
  const program = (p: DiffPair): boolean => opts.extDiff && (externalFor(DriverSet.of(opts.repo, cx).forPath(p.two.path), opts, cx)?.trustExitCode ?? false);
  const hidden = new Painter(NOWHERE, opts, colors, { silent: true });
  const differs = (p: DiffPair, i: number): boolean => showPatch(p, opts, { ...cx, out: NOWHERE }, { painter: hidden, counter: i + 1, total });

  let separate = false;
  if (["raw", "name-only", "name-status", "check"].some((f) => opts.formats.has(f as "raw"))) {
    pairs.forEach((p, i) => {
      const ask = program(p);
      if (selective || ask) {
        if (differs(p, i)) found.changes = true;
        else if (!ask) return;
      } else found.changes = true;
      if (opts.has("raw") || opts.has("name-status")) out.write(rawLine(p, opts));
      else if (opts.has("name-only")) out.write(lead + pathField(shownPath(p.two.path, opts), opts));
      else if (checkPair(p, opts, cx, colors)) found.checkFailed = true;
    });
    separate = true;
  }

  let files: FileStat[] | null = null;
  const byLines = opts.has("dirstat") && opts.dirstat.mode === "lines";
  if (opts.has("stat") || opts.has("shortstat") || opts.has("numstat") || byLines) {
    files = diffStat(pairs, opts, cx);
    if (files.length) found.changes = true;
    if (opts.has("numstat")) showNumstat(files, opts, cx);
    if (opts.has("stat")) showStat(files, opts, cx, color);
    if (opts.has("shortstat") && files.length) out.write(shortStat(files, lead));
    if (byLines) showDirstat(pairs, opts, cx, files);
    separate = true;
  }
  if (opts.has("dirstat") && !byLines) showDirstat(pairs, opts, cx, null);
  if (opts.has("summary") && showSummary(pairs, opts, cx)) separate = true;

  if (opts.has("no-output")) {
    if (!opts.exitCode) return;
    pairs.some((p, i) => {
      if (!(selective || program(p)) || differs(p, i)) found.changes = true;
      return found.changes;
    });
  }
  if (opts.has("patch")) {
    if (separate) out.write((opts.nul ? "\0" : `${lead}\n`) + (cx.patchLead ?? ""));
    const painter = new Painter(out, opts, colors, { defer: opts.colorMoved !== "no" && color, bare: cx.nested !== undefined, dual: cx.nested?.dual ?? false });
    patches.forEach((p, i) => {
      if (showPatch(p, opts, cx, { painter, counter: i + 1, total: patches.length })) found.changes = true;
    });
    painter.flush((lines) => markMoved(lines, opts));
  }
}

const pathField = (path: BStr, opts: DiffOptions): BStr => (opts.nul ? `${path}\0` : `${quotePath(path, quotesHigh(opts.repo))}\n`);

/** One line of --raw, or of --name-status. */
export function rawLine(p: DiffPair, opts: DiffOptions): BStr {
  const { one, two } = p;
  const tab = opts.nul ? "\0" : "\t";
  let s = opts.linePrefix;
  if (!opts.has("name-status")) {
    // Rename detection may have found out the ids of files in the work tree.
    const id = (x: DiffSide): BStr => rawId(x.hashed ?? x.oid, opts);
    s += `:${modeStr(one.mode)} ${modeStr(two.mode)} ${id(one)} ${id(two)} `;
  }
  const score = p.score > 0 || p.source ? String(Math.floor((p.score * 100) / 60000)).padStart(3, "0") : "";
  s += p.status + score + tab;
  if (p.status === "R" || p.status === "C") {
    const high = quotesHigh(opts.repo);
    const name = (x: BStr): BStr => (opts.nul ? x : quotePath(x, high));
    return `${s}${name(shownPath(one.path, opts))}${tab}${name(shownPath(two.path, opts))}${opts.nul ? "\0" : "\n"}`;
  }
  return s + pathField(shownPath(one.mode ? one.path : two.path, opts), opts);
}

/** Say when rename detection gave up because of its limit. */
export function warnRenameLimit(opts: DiffOptions): void {
  const { limitNeeded, fewerCopies } = opts.found;
  const ctx = opts.repo?.ctx;
  if (!ctx || !limitNeeded) return;
  ctx.warning(fewerCopies ? "only found copies from modified paths due to too many files." : "exhaustive rename detection was skipped due to too many files.");
  ctx.warning(`you may want to set your diff.renameLimit variable to at least ${limitNeeded} and retry the command.`);
}

/** The status a diff command exits with: 1 for differences with --exit-code, 2 for --check, 3 for both. */
export function diffStatus(opts: DiffOptions): number {
  const { found } = opts;
  return (opts.exitCode && found.changes ? 1 : 0) | (opts.has("check") && found.checkFailed ? 2 : 0);
}
