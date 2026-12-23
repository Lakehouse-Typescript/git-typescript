import { S_IFMT } from "../platform/types.js";
import { modeStr } from "../objects/tree.js";
import { bin, splitLines, type BStr } from "../util/bytes.js";
import { diffColors } from "./colors.js";
import { quotePath } from "../util/quote.js";
import { terminalColumns } from "../util/column.js";
import { displayWidth } from "../util/width.js";
import { sameContent, sideBytes, sideSize } from "./content.js";
import type { DiffContext } from "./diffcore.js";
import { DriverSet } from "./driver.js";
import type { DiffOptions } from "./options.js";
import { quotesHigh, shownPath } from "./names.js";
import type { ShowContext } from "./output.js";
import { comparePieces, cutPieces } from "./similarity.js";
import { compareText, countLines } from "./text.js";
import type { DiffPair, DiffSide } from "./types.js";

/** Summaries of a comparison: --stat and its relatives, --dirstat, --summary. */

export interface FileStat {
  path: BStr;
  /** Old name of a rename or copy. */
  from?: BStr;
  added: number;
  deleted: number;
  binary: boolean;
  pair: DiffPair;
  unmerged?: boolean;
}

/** Added and deleted lines per file; bytes for binary files. */
export function diffStat(pairs: DiffPair[], opts: DiffOptions, cx: DiffContext = {}): FileStat[] {
  const out: FileStat[] = [];
  const drivers = DriverSet.of(opts.repo, cx);
  const { repo } = opts;
  for (const pair of pairs) {
    const { one, two } = pair;
    if (isTree(one) || isTree(two)) continue;
    const renamed = one.path !== two.path;
    const f: FileStat = { path: shownPath((pair.status === "U" ? one : two).path, opts), added: 0, deleted: 0, binary: false, pair };
    if (pair.status === "U") {
      out.push({ ...f, unmerged: true });
      continue;
    }
    if (renamed) f.from = shownPath(one.path, opts);
    const equal = one.mode !== 0 && two.mode !== 0 && !one.dirty && !two.dirty && sameContent(one, two, repo, cx);
    // Only the stat data was old.
    if (equal && pair.status !== "R" && pair.status !== "C" && one.mode === two.mode) continue;
    if (drivers.isBinary(one, repo, cx) || drivers.isBinary(two, repo, cx)) {
      f.binary = true;
      if (!equal) {
        f.added = sideSize(two, repo, cx);
        f.deleted = sideSize(one, repo, cx);
      }
    } else if (pair.rewrite) {
      f.deleted = splitLines(bin(sideBytes(one, repo, cx))).length;
      f.added = splitLines(bin(sideBytes(two, repo, cx))).length;
    } else if (!equal && !(one.dirty | two.dirty && one.oid === two.oid)) {
      const driver = drivers.forPath(one.mode ? one.path : two.path);
      const t = compareText(bin(sideBytes(one, repo, cx)), bin(sideBytes(two, repo, cx)), opts, driver);
      Object.assign(f, countLines(t, opts));
      // Nothing left after ignoring what the options say.
      if (f.added + f.deleted === 0 && pair.status !== "R" && pair.status !== "C" && one.mode === two.mode) continue;
    }
    out.push(f);
  }
  return out;
}

const isTree = (s: DiffSide): boolean => (s.mode & S_IFMT) === 0o040000;

/** "a/{b => c}/d" for a rename. */
export function renameLabel(a: BStr, b: BStr, quoteHigh: boolean): BStr {
  if (quotePath(a, quoteHigh) !== a || quotePath(b, quoteHigh) !== b) return `${quotePath(a, quoteHigh)} => ${quotePath(b, quoteHigh)}`;
  let lead = 0;
  for (let i = 0; i < a.length && i < b.length && a[i] === b[i]; i++) if (a[i] === "/") lead = i + 1;
  let tail = 0;
  // The slash that ends the common start may also begin the common end.
  const stop = lead ? lead - 1 : 0;
  for (let i = 0; a.length - i >= stop && b.length - i >= stop && (i === 0 || a[a.length - i] === b[b.length - i]); i++) {
    if (i > 0 && a[a.length - i] === "/") tail = i;
  }
  const mid = (s: BStr): BStr => s.slice(lead, Math.max(lead, s.length - tail));
  const core = `${mid(a)} => ${mid(b)}`;
  if (lead + tail === 0) return core;
  return `${a.slice(0, lead)}{${core}}${a.slice(a.length - tail)}`;
}

function label(f: FileStat, opts: DiffOptions): BStr {
  const high = quotesHigh(opts.repo);
  let s = f.from !== undefined ? renameLabel(f.from, f.path, high) : quotePath(f.path, high);
  if (opts.compactSummary) {
    const c = f.from !== undefined && !(f.pair.one.mode && f.pair.two.mode) ? "" : compactNote(f.pair);
    if (c) s += ` (${c})`;
  }
  return s;
}

function compactNote(p: DiffPair): string {
  const { one, two } = p;
  const link = (m: number): boolean => (m & S_IFMT) === 0o120000;
  const exec = (m: number): boolean => (m & 0o777) === 0o755;
  if (p.status === "U") return "";
  if (one.mode === 0) return link(two.mode) ? "new +l" : exec(two.mode) ? "new +x" : "new";
  if (two.mode === 0) return "gone";
  if (one.mode === two.mode) return "";
  if (link(one.mode) && !link(two.mode)) return "mode -l";
  if (!link(one.mode) && link(two.mode)) return "mode +l";
  if (!exec(one.mode) && exec(two.mode)) return "mode +x";
  return exec(one.mode) && !exec(two.mode) ? "mode -x" : "";
}

export function showStat(files: readonly FileStat[], opts: DiffOptions, cx: ShowContext, color: boolean): void {
  if (files.length === 0) return;
  const lead = opts.linePrefix;
  const names = files.map((f) => label(f, opts));
  const widths = names.map((n) => displayWidth(n));
  const count = opts.statCount || files.length;
  const ctx = opts.repo?.ctx ?? cx.ctx;
  const columns = opts.fitTerminal && ctx ? terminalColumns(ctx) : 80;
  let shownMax = 0;
  let most = 0;
  let digits = 1;
  /** Room for "Unmerged" and "Bin 1 -> 2 bytes", number column included. */
  let words = 0;
  const total = Math.min(count, files.length);
  for (let i = 0; i < total; i++) {
    const f = files[i]!;
    shownMax = Math.max(shownMax, widths[i]!);
    if (f.unmerged) words = Math.max(words, 8);
    else if (f.binary) {
      words = Math.max(words, 14 + String(f.added).length + String(f.deleted).length);
      digits = 3;
    } else most = Math.max(most, f.added + f.deleted);
  }
  digits = Math.max(digits, String(most).length);
  const width = Math.max((opts.statWidth || columns) - displayWidth(lead), 16 + 6 + digits);
  let graph = most + 4 > words ? most : words - 4;
  if (opts.statGraphWidth && opts.statGraphWidth < graph) graph = opts.statGraphWidth;
  let name = opts.statNameWidth > 0 && opts.statNameWidth < shownMax ? opts.statNameWidth : shownMax;
  if (name + digits + 6 + graph > width) {
    const cap = Math.floor((width * 3) / 8) - digits - 6;
    if (graph > cap) graph = Math.max(cap, 6);
    if (opts.statGraphWidth && graph > opts.statGraphWidth) graph = opts.statGraphWidth;
    if (name > width - digits - 6 - graph) name = width - digits - 6 - graph;
    else graph = width - digits - 6 - name;
  }
  const colors = diffColors(opts.config, color);
  const paint = (slot: "old" | "new", s: BStr): BStr => (color && s !== "" ? `${colors[slot]}${s}${colors.reset}` : s);
  let out = "";
  for (let i = 0; i < total; i++) {
    const f = files[i]!;
    let text = names[i]!;
    let w = widths[i]!;
    let dots = "";
    if (w > name) {
      dots = "...";
      const room = Math.max(name - 3, 0);
      while (w > room && text !== "") {
        const n = charLength(text);
        w -= displayWidth(text.slice(0, n));
        text = text.slice(n);
      }
      const slash = text.indexOf("/");
      if (slash >= 0) {
        w -= displayWidth(text.slice(0, slash));
        text = text.slice(slash);
      }
      w += 3;
    }
    const head = `${lead} ${dots}${text}${" ".repeat(Math.max(0, name - w))} |`;
    if (f.unmerged) {
      out += `${head} Unmerged\n`;
      continue;
    }
    if (f.binary) {
      out += `${head} ${"Bin".padStart(digits)}`;
      if (f.added || f.deleted) out += ` ${paint("old", String(f.deleted))} -> ${paint("new", String(f.added))} bytes`;
      out += "\n";
      continue;
    }
    let add = f.added;
    let del = f.deleted;
    if (graph <= most) {
      let t = scale(add + del, graph, most);
      if (t < 2 && add && del) t = 2;
      if (add < del) {
        add = scale(add, graph, most);
        del = t - add;
      } else {
        del = scale(del, graph, most);
        add = t - del;
      }
    }
    out += `${head} ${String(f.added + f.deleted).padStart(digits)}${f.added + f.deleted ? " " : ""}${paint("new", "+".repeat(add))}${paint("old", "-".repeat(del))}\n`;
  }
  if (files.length > total) out += `${lead} ...\n`;
  cx.out.write(out + shortStat(files, lead));
}

function charLength(s: BStr): number {
  const c = s.charCodeAt(0);
  const n = c < 0xc0 ? 1 : c < 0xe0 ? 2 : c < 0xf0 ? 3 : 4;
  return Math.min(n, s.length);
}

function scale(n: number, width: number, most: number): number {
  return n ? 1 + Math.floor((n * (width - 1)) / most) : 0;
}

/** " 2 files changed, 3 insertions(+), 1 deletion(-)" */
export function shortStat(files: readonly FileStat[], lead: BStr = ""): BStr {
  let n = 0;
  let add = 0;
  let del = 0;
  for (const f of files) {
    if (f.unmerged) continue;
    n++;
    if (!f.binary) {
      add += f.added;
      del += f.deleted;
    }
  }
  return `${lead}${statSummary(n, add, del)}\n`;
}

export function statSummary(files: number, add: number, del: number): string {
  if (files === 0) return " 0 files changed";
  let s = ` ${files} file${files === 1 ? "" : "s"} changed`;
  if (add || del === 0) s += `, ${add} insertion${add === 1 ? "" : "s"}(+)`;
  if (del || add === 0) s += `, ${del} deletion${del === 1 ? "" : "s"}(-)`;
  return s;
}

export function showNumstat(files: readonly FileStat[], opts: DiffOptions, cx: ShowContext): void {
  const high = quotesHigh(opts.repo);
  let out = "";
  for (const f of files) {
    out += opts.linePrefix;
    out += f.binary ? "-\t-\t" : `${f.added}\t${f.deleted}\t`;
    if (opts.nul) out += f.from !== undefined ? `\0${f.from}\0${f.path}\0` : `${f.path}\0`;
    else out += `${f.from !== undefined ? renameLabel(f.from, f.path, high) : quotePath(f.path, high)}\n`;
  }
  cx.out.write(out);
}

// ---- dirstat

/** Share of the changes in each directory. */
export function showDirstat(pairs: DiffPair[], opts: DiffOptions, cx: ShowContext, files: readonly FileStat[] | null): void {
  const { mode, permille, cumulative } = opts.dirstat;
  const list: { path: BStr; damage: number }[] = [];
  if (mode === "lines") {
    for (const f of files ?? diffStat(pairs, opts, cx)) {
      let n = f.added + f.deleted;
      if (f.binary) n = Math.ceil(n / 64);
      list.push({ path: f.path, damage: n });
    }
  } else {
    for (const p of pairs) {
      const { one, two } = p;
      if (p.status === "U") continue;
      let damage = 0;
      if (one.mode && two.mode && one.file === undefined && sameContent(one, two, opts.repo, cx)) damage = 0;
      else if (mode === "files") damage = 1;
      else {
        const x = sideBytes(one, opts.repo, cx);
        const y = sideBytes(two, opts.repo, cx);
        if (one.mode && two.mode) {
          const { kept, added } = comparePieces(cutPieces(x), cutPieces(y));
          damage = x.length - kept + added;
        } else damage = x.length + y.length;
        if (damage === 0) damage = 1;
      }
      list.push({ path: two.path, damage });
    }
  }
  const total = list.reduce((n, f) => n + f.damage, 0);
  if (total === 0) return;
  list.sort((a, b) => (a.path < b.path ? -1 : 1));
  const high = quotesHigh(opts.repo);
  let at = 0;
  let out = "";
  const gather = (base: BStr): number => {
    let sum = 0;
    let sources = 0;
    while (at < list.length && list[at]!.path.startsWith(base)) {
      const slash = list[at]!.path.indexOf("/", base.length);
      if (slash >= 0) {
        sum += gather(list[at]!.path.slice(0, slash + 1));
        sources++;
      } else {
        sum += list[at++]!.damage;
        sources += 2;
      }
    }
    // The top, and directories that only pass on one subdirectory, are left out.
    if (base !== "" && sources !== 1 && sum) {
      const share = Math.floor((sum * 1000) / total);
      if (share >= permille) {
        out += `${opts.linePrefix}${String(Math.floor(share / 10)).padStart(4)}.${share % 10}% ${quotePath(base, high)}\n`;
        if (!cumulative) return 0;
      }
    }
    return sum;
  };
  gather("");
  cx.out.write(out);
}

// ---- summary

/** " create mode 100644 file" and its relatives. Returns whether there was anything to say. */
export function showSummary(pairs: readonly DiffPair[], opts: DiffOptions, cx: ShowContext): boolean {
  const high = quotesHigh(opts.repo);
  let out = "";
  const lead = opts.linePrefix;
  for (const p of pairs) {
    const { one, two } = p;
    const pct = Math.floor((p.score * 100) / 60000);
    const modes = (name: BStr | null): void => {
      if (one.mode && two.mode && one.mode !== two.mode) out += `${lead} mode change ${modeStr(one.mode)} => ${modeStr(two.mode)}${name === null ? "" : ` ${name}`}\n`;
    };
    if (p.status === "A") out += `${lead} create mode ${modeStr(two.mode)} ${quotePath(two.path, high)}\n`;
    else if (p.status === "D") out += `${lead} delete mode ${modeStr(one.mode)} ${quotePath(one.path, high)}\n`;
    else if (p.status === "R" || p.status === "C") {
      out += `${lead} ${p.status === "R" ? "rename" : "copy"} ${renameLabel(one.path, two.path, high)} (${pct}%)\n`;
      modes(null);
    } else if (p.status !== "U" || p.score) {
      const name = quotePath(two.path, high);
      if (p.rewrite || p.status === "U") out += `${lead} rewrite ${name} (${pct}%)\n`;
      modes(p.rewrite || p.status === "U" ? null : name);
    }
  }
  cx.out.write(out);
  return out !== "";
}
