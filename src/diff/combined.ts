import { modeStr } from "../objects/tree.js";
import type { Oid } from "../objects/hash.js";
import type { Index } from "../index/index.js";
import { S_IFDIR, S_IFMT } from "../platform/types.js";
import type { Repository } from "../repository.js";
import { bin, splitLines, trimEndBytes, type BStr } from "../util/bytes.js";
import type { WorkTree } from "../worktree/worktree.js";
import { diffColors } from "./colors.js";
import { diffTreeIndex, diffTrees, side } from "./compare.js";
import { diffcore, type DiffContext } from "./diffcore.js";
import { sideBytes, sideId } from "./content.js";
import { DriverSet } from "./driver.js";
import { quotesHigh, shownPath } from "./names.js";
import type { DiffOptions } from "./options.js";
import { showDiff, type ShowContext } from "./output.js";
import { paintLine } from "./painter.js";
import { abbreviate, prefixed } from "./patch.js";
import { lineOptions } from "./pickaxe.js";
import { quotePath } from "../util/quote.js";
import { convertedText } from "./textconv.js";
import type { DiffPair, DiffSide, DiffStatus } from "./types.js";
import { diffLines, lineKey } from "./xdiff.js";

/** One result shown against several parents at once (-c, --cc). */

export interface CombineContext extends ShowContext {
  /** --cc: leave out hunks where the result is just what some parent had. */
  dense: boolean;
  /** Name the file as each parent had it. */
  allPaths?: boolean;
  /** Called once, right before the first output. */
  before?: () => void;
}
export interface CombinedFile {
  /** The result; mode 0 when it is gone. */
  two: DiffSide;
  parents: { one: DiffSide; status: DiffStatus }[];
}

/** Trees against a tree, or against the work tree when `result` is null. */
export function showCombined(repo: Repository, parents: readonly Oid[], result: Oid | null, opts: DiffOptions, cx: CombineContext): void {
  const inner = opts.clone();
  inner.recursive = true;
  inner.reverse = false;
  inner.follow = false;
  const compare = (parent: Oid): DiffPair[] => {
    const pairs = result === null ? diffTreeIndex(repo, parent, repo.readIndex(), cx.wt ?? null, inner) : diffTrees(repo, parent, result, inner);
    return diffcore(pairs, inner, cx);
  };
  const lists = parents.map(compare);
  const first = ["stat", "numstat", "shortstat", "dirstat", "summary"].some((f) => opts.has(f as "stat"));
  let started = false;
  const start = (): void => {
    if (!started) cx.before?.();
    started = true;
  };
  if (first && lists[0]!.length) {
    start();
    const o = opts.clone();
    for (const f of ["raw", "patch", "name-only", "name-status", "check"] as const) o.formats.delete(f);
    showDiff(lists[0]!, o, cx);
  }
  const files: CombinedFile[] = [];
  const rest = lists.slice(1).map((l) => new Map(l.map((p) => [p.two.path, p])));
  for (const p of lists[0] ?? []) {
    const all = [p, ...rest.map((m) => m.get(p.two.path))];
    if (all.every((x) => x !== undefined)) files.push({ two: p.two, parents: all.map((x) => ({ one: x.one, status: x.status })) });
  }
  showFiles(files, opts, cx, first && lists[0]!.length > 0, start);
}

function showFiles(files: readonly CombinedFile[], opts: DiffOptions, cx: CombineContext, separate: boolean, start: () => void): void {
  if (files.length === 0) return;
  if (opts.has("raw") || opts.has("name-only") || opts.has("name-status")) {
    start();
    for (const f of files) cx.out.write(rawCombined(f, opts, cx));
    separate = true;
  }
  if (!opts.has("patch")) return;
  if (separate) cx.out.write(`${opts.linePrefix}\n`);
  for (const f of files) {
    const text = combinedPatch(f, opts, cx);
    if (text === "") continue;
    start();
    cx.out.write(text);
  }
}

/** Unmerged paths of the index: our and their version against the work tree. */
export function showCombinedFiles(repo: Repository, ix: Index, wt: WorkTree, opts: DiffOptions, cx: CombineContext, o: { silentMissing?: boolean } = {}): void {
  const spec = opts.pathspec && !opts.pathspec.empty ? opts.pathspec : null;
  const { nullOid } = repo.algo;
  const { entries } = ix;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!;
    if (e.stage === 0 || (spec && !spec.matches(e.path))) continue;
    const { path } = e;
    const stages = ix.stages(path);
    while (entries[i + 1]?.path === path) i++;
    const st = wt.lstat(path);
    if (!st && o.silentMissing) continue;
    const two = st ? side(path, wt.modeFor(st), nullOid, { worktree: true }) : side(path, 0, nullOid);
    const parents = [stages[1], stages[2]].map((s): CombinedFile["parents"][number] => ({ one: side(path, s?.mode ?? 0, s?.oid ?? nullOid), status: s ? (st ? "M" : "D") : "A" }));
    if (opts.has("raw") || opts.has("name-only") || opts.has("name-status")) cx.out.write(rawCombined({ two, parents }, opts, cx));
    if (opts.has("patch")) cx.out.write(combinedPatch({ two, parents }, opts, cx));
  }
}

function rawCombined(f: CombinedFile, opts: DiffOptions, cx: CombineContext): BStr {
  const tab = opts.nul ? "\0" : "\t";
  const end = opts.nul ? "\0" : "\n";
  const high = quotesHigh(opts.repo);
  const name = (p: BStr): BStr => (opts.nul ? shownPath(p, opts) : quotePath(shownPath(p, opts), high));
  let s = opts.linePrefix;
  if (opts.has("raw")) {
    const id = (o: Oid): BStr => (opts.abbrev === null ? o : abbreviate(o, opts, opts.abbrev));
    const sides = [...f.parents.map((p) => p.one), f.two];
    s += `${":".repeat(f.parents.length)}${sides.map((x) => modeStr(x.mode)).join(" ")} ${sides.map((x) => id(x.oid)).join(" ")} `;
  }
  if (opts.has("raw") || opts.has("name-status")) s += f.parents.map((p) => p.status).join("") + tab;
  if (cx.allPaths) for (const p of f.parents) s += (p.one.mode === 0 ? name(f.two.path) : name(p.one.path)) + tab;
  return s + name(f.two.path) + end;
}

/** A line the result lacks, with the parents that had it as bits. */
interface Lost {
  text: BStr;
  key: BStr;
  parents: number;
}
interface Slot {
  /** Lost lines that belong before this line. */
  lost: Lost[];
  /** Parents that do not have this line. */
  added: number;
}

const kindOf = (s: DiffSide): number => s.mode & S_IFMT;

export function combinedPatch(f: CombinedFile, opts: DiffOptions, cx: CombineContext): BStr {
  const { repo } = opts;
  const { two, parents } = f;
  if (kindOf(two) === S_IFDIR || parents.some((p) => kindOf(p.one) === S_IFDIR)) return "";
  const drivers = DriverSet.of(repo, cx);
  const driver = drivers.forPath(two.path);
  const n = parents.length;
  const sides = parents.map((p) => p.one);
  const colors = diffColors(repo, opts.useColor(cx.out));
  const textOf = (s: DiffSide): BStr => {
    const conv = opts.textconv && s.mode ? drivers.converter({ ...s, path: two.path }) : null;
    return conv ? convertedText(s, conv, opts, cx) : bin(sideBytes(s, repo, cx));
  };
  const converts = opts.textconv && driver.textconv !== null;
  const binary = !opts.text && !converts && [...sides, two].some((s) => drivers.isBinary(s, repo, cx));
  const modesDiffer = sides.some((s) => s.mode !== two.mode);

  const lead = opts.linePrefix;
  const high = quotesHigh(repo);
  const meta = (s: BStr): BStr => `${lead}${colors.meta}${s}${colors.reset}\n`;
  const header = (withNames: boolean): BStr => {
    const path = shownPath(two.path, opts);
    let s = meta(`diff --${cx.dense ? "cc" : "combined"} ${prefixed("", path, high)}`);
    const len = opts.fullIndex ? two.oid.length : opts.abbrev;
    s += meta(`index ${sides.map((x) => abbreviate(idOf(x, opts, cx), opts, len)).join(",")}..${abbreviate(idOf(two, opts, cx), opts, len)}`);
    if (modesDiffer) {
      if (two.mode === 0) s += meta(`deleted file mode ${sides.map((x) => modeStr(x.mode)).join(",")}`);
      else if (sides.every((x) => x.mode === 0)) s += meta(`new file mode ${modeStr(two.mode)}`);
      else s += meta(`mode ${sides.map((x) => modeStr(x.mode)).join(",")}..${modeStr(two.mode)}`);
    }
    if (!withNames) return s;
    if (cx.allPaths) for (const x of parents) s += meta(`--- ${x.one.mode === 0 ? "/dev/null" : prefixed(opts.srcPrefix, shownPath(x.one.path, opts), high)}`);
    else s += meta(`--- ${sides.every((x) => x.mode === 0) ? "/dev/null" : prefixed(opts.srcPrefix, path, high)}`);
    return s + meta(`+++ ${two.mode === 0 ? "/dev/null" : prefixed(opts.dstPrefix, path, high)}`);
  };
  if (binary) return `${header(false)}${lead}Binary files differ\n`;

  // ---- which parents differ where
  const bare = (l: BStr): BStr => l.replace(/\n$/, "");
  const ours = splitLines(textOf(two));
  const result = ours.map(bare);
  const slots: Slot[] = Array.from({ length: result.length + 1 }, () => ({ lost: [], added: 0 }));
  const lines = { ...lineOptions(opts, driver), anchors: [] };
  // Lost lines are matched up a little more loosely than --ignore-cr-at-eol says.
  const key = (l: BStr): BStr => lineKey(l, { ...lines, atEol: lines.atEol || lines.crAtEol });
  const seen = new Map<Oid, number>();
  parents.forEach((p, i) => {
    const bit = 1 << i;
    const id = `${p.one.mode === 0} ${idOf(p.one, opts, cx)}`;
    const twin = seen.get(id);
    if (twin !== undefined) {
      // The same content once more: whatever its twin has or lacks.
      for (const s of slots) {
        if (s.added & (1 << twin)) s.added |= bit;
        for (const l of s.lost) if (l.parents & (1 << twin)) l.parents |= bit;
      }
      return;
    }
    seen.set(id, i);
    const theirs = splitLines(p.one.mode === 0 ? "" : textOf(p.one));
    for (const c of diffLines(theirs, ours, lines)) {
      for (let k = 0; k < c.bLen; k++) slots[c.b + k]!.added |= bit;
      if (c.aLen) merge(slots[c.b]!, theirs.slice(c.a, c.a + c.aLen).map(bare).map((text) => ({ text, key: key(text), parents: bit })));
    }
  });

  const marked = slots.map((s) => s.added !== 0 || s.lost.length > 0);
  const hunks = findHunks(slots, marked, result.length, n, opts, cx.dense);
  if (hunks.length === 0 && !modesDiffer) return "";

  // ---- printing
  const place = new Array<number>(n).fill(1);
  let at = 0;
  const advance = (to: number): void => {
    for (; at < to; at++) {
      const s = slots[at]!;
      for (let p = 0; p < n; p++) {
        for (const l of s.lost) if (l.parents & (1 << p)) place[p]!++;
        if (at < result.length && !(s.added & (1 << p))) place[p]!++;
      }
    }
  };
  let out = header(true);
  const { reset } = colors;
  const markers = "@".repeat(n + 1);
  const column = (mask: number, sign: string): string => {
    let s = "";
    for (let p = 0; p < n; p++) s += mask & (1 << p) ? sign : " ";
    return s;
  };
  const paint = (color: BStr, text: BStr): BStr => lead + paintLine(color, reset, text + "\n");
  for (const h of hunks) {
    // Only the lines since the last hunk are searched.
    let func = "";
    for (let i = at; i < h.from; i++) {
      const l = result[i]!;
      if (/^[A-Za-z_$]/.test(l)) func = l;
    }
    advance(h.from);
    const starts = place.slice();
    let body = "";
    let hidden = 0;
    for (let i = h.from; i < h.to; i++) {
      const s = slots[i]!;
      if (marked[i]) for (const l of s.lost) body += paint(colors.old, column(l.parents, "-") + l.text);
      if (opts.context === 0 && !s.added) {
        hidden++;
        continue;
      }
      if (i >= result.length) continue;
      const line = result[i]!;
      if (s.added) body += paint(colors.new, column(s.added, "+") + line);
      else if (opts.suppressBlankEmpty && line === "") body += `${lead}\n`;
      else body += paint(colors.context, column(0, " ") + line);
    }
    advance(h.to);
    // Without context the slot after the last line is taken off as well, and the reader sees the count wrap around.
    const size = (lines: number): string => (lines < hidden ? "18446744073709551615" : String(lines - hidden));
    const ranges = starts.map((s, p) => `-${s},${size(place[p]! - s)}`);
    out += `${lead}${colors.frag}${markers} ${ranges.join(" ")} +${h.from + 1},${size(Math.min(h.to, result.length) - h.from)} ${markers}${reset}`;
    const title = trimEndBytes(func.slice(0, 40)).slice(0, -1);
    if (title !== "") out += `${colors.context} ${reset}${colors.func}${title}${reset}`;
    out += `\n${body}`;
  }
  return out;
}

function idOf(s: DiffSide, opts: DiffOptions, cx: DiffContext): Oid {
  return s.worktree && s.mode ? sideId(s, opts.repo, cx) : s.oid;
}

/** Fit the lines another parent lost into those already known, sharing equal ones. */
function merge(slot: Slot, more: Lost[]): void {
  const { lost } = slot;
  if (lost.length === 0) {
    slot.lost = more;
    return;
  }
  const n = lost.length;
  const m = more.length;
  const len: Int32Array[] = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      len[i]![j] = lost[i - 1]!.key === more[j - 1]!.key ? len[i - 1]![j - 1]! + 1 : Math.max(len[i - 1]![j]!, len[i]![j - 1]!);
    }
  }
  const out: Lost[] = [];
  let i = n;
  let j = m;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && lost[i - 1]!.key === more[j - 1]!.key) {
      i--;
      j--;
      out.push({ ...lost[i]!, parents: lost[i]!.parents | more[j]!.parents });
    } else if (j > 0 && (i === 0 || len[i]![j - 1]! >= len[i - 1]![j]!)) out.push(more[--j]!);
    else out.push(lost[--i]!);
  }
  slot.lost = out.reverse();
}

interface Range {
  from: number;
  to: number;
}

function findHunks(slots: readonly Slot[], marked: boolean[], count: number, parents: number, opts: DiffOptions, dense: boolean): Range[] {
  const all = 2 ** parents - 1;
  /** The same parents differ in every line, and the others agree with the result. */
  const dull = (from: number, to: number): boolean => {
    let mask = -1;
    for (let i = from; i < to; i++) {
      const s = slots[i]!;
      for (const m of [...s.lost.map((l) => l.parents), ...(s.added ? [s.added] : [])]) {
        if (mask < 0) mask = m;
        else if (m !== mask) return false;
      }
    }
    return mask !== all;
  };
  if (dense) {
    for (let i = 0; i <= count; ) {
      if (!marked[i]) {
        i++;
        continue;
      }
      let end = i;
      for (let next = i; next >= 0; ) {
        for (end = next; marked[end]; end++);
        const reach = (slots[end - 1]!.added ? end : end - 1) + opts.context;
        next = marked.indexOf(true, end);
        if (next >= reach) break;
      }
      if (dull(i, end)) marked.fill(false, i, end);
      i = end;
    }
  }
  const out: Range[] = [];
  for (let i = 0; i <= count; i++) {
    if (!marked[i]) continue;
    const from = Math.max(0, i - opts.context);
    // The slot past the last line only holds lost lines.
    const own = slots[i]!.added || opts.context === 0 ? 1 : 0;
    const to = Math.min(i + own + opts.context, count + 1);
    const last = out[out.length - 1];
    if (last && from <= last.to) last.to = Math.max(last.to, to);
    else out.push({ from, to });
  }
  return out;
}
