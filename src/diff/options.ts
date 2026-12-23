import type { OptTraits, Options, Spelled } from "../cli/options.js";
import type { Repository } from "../repository.js";
import type { Pathspec } from "../worktree/pathspec.js";
import type { Config } from "../config/config.js";
import type { Oid } from "../objects/hash.js";
import type { BStr } from "../util/bytes.js";
import { fatal, GitError } from "../util/errors.js";
import { autoColor, colorWhen, type ColorWhen } from "../util/color.js";
import type { Output } from "../util/io.js";
import { MAX_SCORE, type DiffFormat, type DiffPair } from "./types.js";
import type { DiffAlgorithm } from "./xdiff.js";

export type { ColorWhen };
export type SubmoduleIgnore = "none" | "untracked" | "dirty" | "all";
export type MovedMode = "no" | "plain" | "blocks" | "zebra" | "dimmed-zebra";
export interface MovedWs {
  atEol?: boolean;
  change?: boolean;
  all?: boolean;
  indentation?: boolean;
}

/** What a comparison came across, besides the pairs themselves. */
export interface DiffFindings {
  changes: boolean;
  /** Files were shown against several versions at once. */
  combined?: boolean;
  checkFailed: boolean;
  /** Rename limit that would have been enough, when detection was cut short. */
  limitNeeded?: number;
  /** Copies were only looked for among changed files. */
  fewerCopies?: boolean;
}

/** Everything that decides which differences are shown, and how. */
export class DiffOptions {
  formats = new Set<DiffFormat>();
  /** Compare below directories. */
  recursive = false;
  /** Also list the tree objects (-t). */
  showTrees = false;
  nul = false;
  /** Hex digits in raw output; null for full names. */
  abbrev: number | null = null;
  fullIndex = false;
  binary = false;
  text = false;
  reverse = false;
  context = 3;
  interHunk = 0;
  functionContext = false;
  algorithm: DiffAlgorithm = "myers";
  /** Given on the command line, so attributes do not override it. */
  algorithmSet = false;
  minimal = false;
  indentHeuristic = true;
  anchors: BStr[] = [];
  wsAll = false;
  wsChange = false;
  wsAtEol = false;
  wsCrAtEol = false;
  ignoreBlankLines = false;
  ignoreRegex: BStr[] = [];
  statWidth = 0;
  statNameWidth = 0;
  statGraphWidth = 0;
  statCount = 0;
  compactSummary = false;
  dirstat: { mode: "changes" | "lines" | "files"; permille: number; cumulative: boolean } = { mode: "changes", permille: 30, cumulative: false };
  detectRename: "none" | "rename" | "copy" = "none";
  renameScore = 0;
  renameLimit = -1;
  renameEmpty = true;
  copiesHarder = false;
  /** -B: scores for breaking and for calling it a rewrite; null when off. */
  breakScore: number | null = null;
  rewriteScore = 0;
  irreversibleDelete = false;
  filter: { include: Set<string>; exclude: Set<string>; allOrNone: boolean } | null = null;
  pickaxe: { kind: "S" | "G" | "object"; needle: BStr; regex: boolean; all: boolean; ignoreCase?: boolean; oids?: Oid[] } | null = null;
  orderFile: BStr | null = null;
  skipTo: BStr | null = null;
  rotateTo: BStr | null = null;
  /** For history commands: start at the next path when the named one did not change. */
  rotateLoosely = false;
  /** Show paths relative to this directory (with trailing slash) and hide the others. */
  relative: BStr | null = null;
  color: ColorWhen = "auto";
  colorMoved: MovedMode = "no";
  colorMovedWs: MovedWs = {};
  wordDiff: "none" | "color" | "plain" | "porcelain" = "none";
  wordRegex: BStr | null = null;
  /** Given on the command line, so drivers do not override it. */
  wordRegexSet = false;
  wsErrorHighlight = { old: false, new: true, context: false };
  submodule: "short" | "log" | "diff" = "short";
  /** null: ask configuration and .gitmodules per submodule. */
  ignoreSubmodules: SubmoduleIgnore | null = null;
  /** For submodules without a setting of their own. */
  submoduleDefault: SubmoduleIgnore = "untracked";
  extDiff = false;
  textconv = false;
  srcPrefix: BStr = "a/";
  dstPrefix: BStr = "b/";
  mnemonicPrefix = false;
  prefixSet = false;
  linePrefix: BStr = "";
  indicators = { new: "+", old: "-", context: " " };
  exitCode = false;
  quiet = false;
  /** null: plumbing default, where `git add -N` entries show in the index but count as new files. */
  itaInvisible: boolean | null = null;
  maxDepth: number | null = null;
  suppressBlankEmpty = false;
  /** Only literally one path, followed across renames. */
  /** Go on beyond renames; "merges" looks at each parent of a merge by itself. */
  follow: false | "path" | "merges" = false;
  output: Output | null = null;
  outputFile: BStr | null = null;
  pathspec: Pathspec | null = null;
  /** Show only the "changed" exit status, stop at the first difference. */
  quick = false;
  /** Set by the machinery when anything differed or --check found problems. */
  found: DiffFindings = { changes: false, checkFailed: false };
  /** Called with the final list instead of printing it. */
  onPairs: ((pairs: DiffPair[]) => void) | null = null;

  constructor(readonly repo: Repository | null) {}

  /** Independent copy, for running another comparison with small changes. */
  clone(): DiffOptions {
    const c = Object.assign(new DiffOptions(this.repo), this);
    c.formats = new Set(this.formats);
    c.found = { changes: false, checkFailed: false };
    return c;
  }

  has(f: DiffFormat): boolean {
    return this.formats.has(f);
  }
  addFormat(f: DiffFormat): void {
    this.formats.delete("no-output");
    this.formats.add(f);
  }
  /** Whether output needs file contents. */
  get wantsPatch(): boolean {
    return this.formats.has("patch");
  }

  /** Settings that plumbing honours too. */
  loadBasicConfig(c: Config): void {
    const limit = c.int("diff.renamelimit");
    if (limit !== null) this.renameLimit = limit;
    this.suppressBlankEmpty = c.bool("diff.suppressblankempty", false);
    const d = c.get("diff.dirstat");
    if (d !== null) for (const m of parseDirstat(this, d)) this.repo?.ctx.warning(`Found errors in 'diff.dirstat' config variable:\n${m}`);
  }

  /** Settings for the commands people use directly: diff, log, show, format-patch. */
  loadUiConfig(c: Config): void {
    this.loadBasicConfig(c);
    const ig = c.get("diff.ignoresubmodules");
    if (ig !== null) this.submoduleDefault = submoduleIgnore(ig, "diff.ignoresubmodules");
    const ui = c.entry("color.diff") ?? c.entry("color.ui");
    if (ui) this.color = colorWhen(ui.value, ui.key);
    const ren = c.entry("diff.renames");
    this.detectRename = !ren ? "rename" : /^cop(y|ies)$/i.test(ren.value ?? "") ? "copy" : c.bool("diff.renames") ? "rename" : "none";
    const ctxLines = c.int("diff.context");
    if (ctxLines !== null) {
      if (ctxLines < 0) throw fatal("bad config variable 'diff.context'", "CONFIG_INVALID");
      this.context = ctxLines;
    }
    const inter = c.int("diff.interhunkcontext");
    if (inter !== null) {
      if (inter < 0) throw fatal("bad config variable 'diff.interhunkcontext'", "CONFIG_INVALID");
      this.interHunk = inter;
    }
    this.indentHeuristic = c.bool("diff.indentheuristic", true);
    const alg = c.get("diff.algorithm");
    if (alg !== null) {
      const a = algorithmName(alg);
      if (!a) throw fatal(`unknown value for config 'diff.algorithm': ${alg}`, "CONFIG_INVALID");
      this.algorithm = a;
    }
    const mv = c.entry("diff.colormoved");
    if (mv) this.colorMoved = movedMode(mv.value ?? "true") ?? "no";
    const mw = c.get("diff.colormovedws");
    if (mw !== null) this.colorMovedWs = parseMovedWs(mw, (m) => this.repo?.ctx.error(m)) ?? {};
    this.statNameWidth = c.int("diff.statnamewidth", 0);
    this.statGraphWidth = c.int("diff.statgraphwidth", 0);
    this.orderFile = this.repo ? c.path("diff.orderfile", this.repo.ctx) : null;
    this.wordRegex = c.get("diff.wordregex");
    const sub = c.get("diff.submodule");
    if (sub !== null) {
      const f = submoduleFormat(sub);
      if (f) this.submodule = f;
      else this.repo?.ctx.warning(`Unknown value for 'diff.submodule' config variable: '${sub}'`);
    }
    const hl = c.get("diff.wserrorhighlight");
    if (hl !== null) parseWsHighlight(this, hl);
    if (c.bool("diff.relative", false) && this.repo) this.relative = this.repo.prefix;
    this.extDiff = true;
    this.textconv = true;
    this.itaInvisible = true;
    this.loadPrefixConfig(c);
  }
  loadPrefixConfig(c: Config): void {
    if (c.bool("diff.noprefix", false)) {
      this.srcPrefix = this.dstPrefix = "";
      this.prefixSet = true;
    } else {
      this.mnemonicPrefix = c.bool("diff.mnemonicprefix", false);
      const s = c.get("diff.srcprefix");
      const d = c.get("diff.dstprefix");
      if (s !== null) this.srcPrefix = s;
      if (d !== null) this.dstPrefix = d;
    }
  }

  useColor(out: Output): boolean {
    if (this.color === "always") return true;
    if (this.color === "never") return false;
    return wantsAutoColor(this.repo, out);
  }

  /** Settle options that depend on one another. Call once after parsing. */
  finish(): void {
    const names = ["name-only", "name-status", "check"].filter((f) => this.formats.has(f as DiffFormat)).map((f) => `'--${f}'`);
    if (this.formats.has("no-output") && names.length) names.push("'-s'");
    if (names.length > 1) {
      const all = ["'--name-only'", "'--name-status'", "'--check'", "'-s'"].slice(0, 4);
      throw fatal(`options ${all.slice(0, 3).join(", ")}, and ${all[3]} cannot be used together`);
    }
    for (const only of ["name-only", "name-status", "check"] as const) if (this.formats.has(only)) this.formats = new Set([only]);
    if (this.pickaxe && this.pickaxe.kind === "G" && this.pickaxe.regex) throw fatal("options '-G' and '--pickaxe-regex' cannot be used together, use '--pickaxe-regex' with '-S'");
    if (this.pickaxe && this.pickaxe.kind === "object" && this.pickaxe.all) throw fatal("options '--pickaxe-all' and '--find-object' cannot be used together, use '--pickaxe-all' with '-G' and '-S'");
    if (this.copiesHarder) this.detectRename = "copy";
    if (["numstat", "stat", "shortstat", "dirstat", "summary", "check", "patch"].some((f) => this.formats.has(f as DiffFormat))) this.recursive = true;
    // Relative output cannot include what lies elsewhere, so hunks of moved code stay honest.
    if (this.pickaxe) this.recursive = true;
    if (this.quiet) {
      this.formats.clear();
      this.formats.add("no-output");
      this.exitCode = true;
      this.quick = true;
    }
    if (this.formats.has("no-output") || this.exitCode) this.recursive = true;
    if (this.fullIndex || this.binary) this.fullIndex = true;
    if (this.follow && this.pathspec && this.pathspec.items.length !== 1) throw fatal("--follow requires exactly one pathspec");
  }
}

export function wantsAutoColor(repo: Repository | null, out: Output): boolean {
  return repo ? autoColor(repo.ctx, repo.config, out) : false;
}
export { colorWhen };

export function algorithmName(v: BStr): DiffAlgorithm | null {
  const l = v.toLowerCase();
  if (l === "myers" || l === "default") return "myers";
  return l === "minimal" || l === "patience" || l === "histogram" ? l : null;
}
export function submoduleIgnore(v: BStr, opt: string): SubmoduleIgnore {
  if (v === "none" || v === "untracked" || v === "dirty" || v === "all") return v;
  throw fatal(`bad ${opt.startsWith("--") ? opt.slice(2) : opt} argument: ${v}`);
}
function submoduleFormat(v: BStr): DiffOptions["submodule"] | null {
  return v === "log" || v === "short" || v === "diff" ? v : null;
}
function movedMode(v: BStr): MovedMode | null {
  const l = v.toLowerCase();
  if (["no", "false", "off", "0", ""].includes(l)) return "no";
  if (["default", "true", "yes", "on", "1", "zebra"].includes(l)) return "zebra";
  if (l === "plain" || l === "blocks" || l === "dimmed-zebra") return l;
  return l === "dimmed_zebra" ? "dimmed-zebra" : null;
}
function parseMovedWs(v: BStr, err: (m: string) => void): MovedWs | null {
  const o: MovedWs = {};
  let bad = false;
  for (const w of v.split(",").map((x) => x.trim())) {
    if (w === "no") Object.assign(o, { atEol: false, change: false, all: false, indentation: false });
    else if (w === "ignore-space-change") o.change = true;
    else if (w === "ignore-space-at-eol") o.atEol = true;
    else if (w === "ignore-all-space") o.all = true;
    else if (w === "allow-indentation-change") o.indentation = true;
    else {
      err(`unknown color-moved-ws mode '${w}', possible values are 'ignore-space-change', 'ignore-space-at-eol', 'ignore-all-space', 'allow-indentation-change'`);
      bad = true;
    }
  }
  if (o.indentation && (o.all || o.atEol || o.change)) {
    err("color-moved-ws: allow-indentation-change cannot be combined with other whitespace modes");
    bad = true;
  }
  return bad ? null : o;
}
function parseWsHighlight(d: DiffOptions, v: BStr): BStr | null {
  const h = { old: false, new: false, context: false };
  for (const w of v.split(",")) {
    if (w === "none") Object.assign(h, { old: false, new: false, context: false });
    else if (w === "default") Object.assign(h, { old: false, new: true, context: false });
    else if (w === "all") Object.assign(h, { old: true, new: true, context: true });
    else if (w === "old" || w === "new" || w === "context") h[w] = true;
    else return v.slice(v.indexOf(w));
  }
  d.wsErrorHighlight = h;
  return null;
}

/** Applies `changes,lines,files,cumulative,<n>`; returns complaints. */
export function parseDirstat(d: DiffOptions, v: BStr): string[] {
  const bad: string[] = [];
  const s = { ...d.dirstat };
  for (const w of v.split(",")) {
    if (w === "") continue;
    if (w === "changes" || w === "lines" || w === "files") s.mode = w;
    else if (w === "cumulative") s.cumulative = true;
    else if (w === "noncumulative") s.cumulative = false;
    else {
      const m = /^(\d+)(?:\.(\d)\d*)?$/.exec(w);
      if (m) s.permille = Number(m[1]) * 10 + Number(m[2] ?? 0);
      else if (/^\d/.test(w)) bad.push(`  Failed to parse dirstat cut-off percentage '${w}'\n`);
      else bad.push(`  Unknown dirstat parameter '${w}'\n`);
    }
  }
  d.dirstat = s;
  return bad.length ? [bad.join("")] : [];
}

/** "50%", "5" (= .5), ".7" as a score out of 60000. Null when malformed. */
export function parseScore(s: BStr): number | null {
  const r = scorePrefix(s);
  return r && r.rest === "" ? r.score : null;
}
function scorePrefix(s: BStr): { score: number; rest: BStr } | null {
  const m = /^(\d*)(?:\.(\d*))?(%?)/.exec(s)!;
  const int = m[1]!;
  const frac = m[2];
  let v: number;
  if (m[3]) v = Number(`${int || "0"}.${frac ?? "0"}`) / 100;
  else if (frac !== undefined) v = Number(`${int || "0"}.${frac || "0"}`);
  else v = int === "" ? 0 : Number(`0.${int}`);
  return { score: Math.floor(MAX_SCORE * Math.min(v, 1)), rest: s.slice(m[0].length) };
}

/** Declare the options shared by the whole diff family. */
export function addDiffOptions(p: Options, d: DiffOptions, extra: { unified?: OptTraits } = {}): void {
  const fail = (m: string): Error => p.fail(m);
  const bad = (how: Spelled, v: BStr | null): Error => fail(`invalid argument to ${how.dashed}${v === null ? "" : `: ${v}`}`);
  p.group("Diff output format options");
  p.flag("p,patch", "generate patch", () => d.addFormat("patch"));
  p.flag("s,no-patch", "suppress diff output", () => {
    d.formats.clear();
    d.formats.add("no-output");
  });
  p.flag("u", "generate patch", () => d.addFormat("patch"));
  p.opt("U,unified", "n", "generate diffs with <n> lines context", (v, _off, how) => {
    if (v !== null) {
      if (!/^\d+$/.test(v)) throw fail(`${how.dashed.replace("-U", "--unified")} expects a non-negative integer`);
      d.context = Number(v);
    }
    d.addFormat("patch");
  }, { noNeg: true, ...extra.unified });
  p.bool("W,function-context", "generate diffs with <n> lines context", (v) => (d.functionContext = v));
  p.flag("raw", "generate the diff in raw format", () => d.addFormat("raw"));
  p.flag("patch-with-raw", "synonym for '-p --raw'", () => (d.addFormat("patch"), d.addFormat("raw")));
  p.flag("patch-with-stat", "synonym for '-p --stat'", () => (d.addFormat("patch"), d.addFormat("stat")));
  p.flag("numstat", "machine friendly --stat", () => d.addFormat("numstat"));
  p.flag("shortstat", "output only the last line of --stat", () => d.addFormat("shortstat"));
  const dirstat = (lead: BStr) => (v: BStr | null, _off: boolean, how: Spelled) => {
    d.addFormat("dirstat");
    const e = parseDirstat(d, lead + (v ?? ""));
    if (e.length) throw fatal(`Failed to parse ${how.dashed === "-X" || how.dashed === "--dirstat" ? "--dirstat/-X" : how.dashed} option parameter:\n${e.join("").replace(/\n$/, "")}`);
  };
  p.opt("X,dirstat", "params", "output the distribution of relative amount of changes for each sub-directory", dirstat(""), { noNeg: true, hint: "<param1>,<param2>..." });
  p.flag("cumulative", "synonym for --dirstat=cumulative", () => dirstat("cumulative")(null, false, { described: "", dashed: "--cumulative" }));
  p.opt("dirstat-by-file", "params", "synonym for --dirstat=files,<param1>,<param2>...", dirstat("files,"), { noNeg: true, hint: "<param1>,<param2>..." });
  p.flag("check", "warn if changes introduce conflict markers or whitespace errors", () => d.addFormat("check"));
  p.flag("summary", "condensed summary such as creations, renames and mode changes", () => d.addFormat("summary"));
  p.flag("name-only", "show only names of changed files", () => d.addFormat("name-only"));
  p.flag("name-status", "show only names and status of changed files", () => d.addFormat("name-status"));
  p.opt("stat", "width", "generate diffstat", (v) => {
    if (v !== null) {
      const m = /^(\d*)(?:,(\d*)(?:,(\d*))?)?$/.exec(v);
      if (!m) throw fail(`invalid --stat value: ${v}`);
      d.statWidth = Number(m[1] || 0);
      d.statNameWidth = Number(m[2] || 0);
      d.statCount = Number(m[3] || 0);
    }
    d.addFormat("stat");
  }, { noNeg: true, hint: "<width>[,<name-width>[,<count>]]" });
  const width = (key: "statWidth" | "statNameWidth" | "statGraphWidth" | "statCount", name: string) => (v: BStr, _o: boolean): void => {
    if (!/^\d+$/.test(v)) throw fail(`--${name} expects a numerical value`);
    d[key] = Number(v);
    d.addFormat("stat");
  };
  p.call("stat-width", "width", "generate diffstat with a given width", width("statWidth", "stat-width"), { noNeg: true });
  p.call("stat-name-width", "width", "generate diffstat with a given name width", width("statNameWidth", "stat-name-width"), { noNeg: true });
  p.call("stat-graph-width", "width", "generate diffstat with a given graph width", width("statGraphWidth", "stat-graph-width"), { noNeg: true });
  p.call("stat-count", "count", "generate diffstat with limited lines", width("statCount", "stat-count"), { noNeg: true });
  p.bool("compact-summary", "generate compact summary in diffstat", (v) => {
    d.compactSummary = v;
    if (v) d.addFormat("stat");
  });
  p.flag("binary", "output a binary diff that can be applied", () => {
    d.binary = true;
    d.addFormat("patch");
  });
  p.bool("full-index", "show full pre- and post-image object names on the \"index\" lines", (v) => (d.fullIndex = v));
  p.opt("color", "when", "show colored diff", (v, off, how) => {
    if (off) d.color = "never";
    else if (v === null) d.color = "always";
    else if (["always", "never", "auto"].includes(v)) d.color = v as ColorWhen;
    else throw fail(`${how.described} expects "always", "auto", or "never"`);
  });
  p.call("ws-error-highlight", "kind", "highlight whitespace errors in the 'context', 'old' or 'new' lines in the diff", (v) => {
    const e = parseWsHighlight(d, v);
    if (e !== null) throw fail(`unknown value after ws-error-highlight=${v.slice(0, v.length - e.length)}`);
  }, { noNeg: true });
  p.flag("z", "do not munge pathnames and use NULs as output field terminators in --raw or --numstat", () => (d.nul = true));
  p.opt("abbrev", "n", "use <n> digits to display object names", (v, off, how) => {
    if (off) d.abbrev = null;
    else if (v === null) d.abbrev = -1;
    else {
      if (!/^\d+$/.test(v)) throw fail(`${how.described} expects a numerical value`);
      const n = Number(v);
      d.abbrev = n && n < 4 ? 4 : Math.min(n, d.repo?.algo.hexsz ?? 64);
    }
  });
  p.call("src-prefix", "prefix", "show the given source prefix instead of \"a/\"", (v) => {
    d.srcPrefix = v;
    d.prefixSet = true;
  }, { noNeg: true });
  p.call("dst-prefix", "prefix", "show the given destination prefix instead of \"b/\"", (v) => {
    d.dstPrefix = v;
    d.prefixSet = true;
  }, { noNeg: true });
  p.call("line-prefix", "prefix", "prepend an additional prefix to every line of output", (v) => (d.linePrefix = v), { noNeg: true });
  p.flag("no-prefix", "do not show any source or destination prefix", () => {
    d.srcPrefix = d.dstPrefix = "";
    d.prefixSet = true;
  });
  p.flag("default-prefix", "use default prefixes a/ and b/", () => {
    d.srcPrefix = "a/";
    d.dstPrefix = "b/";
    d.mnemonicPrefix = false;
    d.prefixSet = true;
  });
  p.int("inter-hunk-context", "n", "show context between diff hunks up to the specified number of lines", (v) => (d.interHunk = v), { noNeg: true });
  for (const [k, what] of [["new", "a new line instead of '+'"], ["old", "an old line instead of '-'"], ["context", "a context instead of ' '"]] as const) {
    p.call(`output-indicator-${k}`, "char", `specify the character to indicate ${what}`, (v, _o, how) => {
      if (v.length > 1) throw fail(`${how.dashed.slice(2)} expects a character, got '${v}'`);
      d.indicators[k] = v;
    }, { noNeg: true });
  }

  p.group("Diff rename options");
  p.opt("B,break-rewrites", "n", "break complete rewrite changes into pairs of delete and create", (v, _o, how) => {
    const a = scorePrefix(v ?? "")!;
    let rest = a.rest;
    let m = 0;
    if (rest.startsWith("/")) {
      const b = scorePrefix(rest.slice(1))!;
      m = b.score;
      rest = b.rest;
    }
    if (rest !== "") throw fail(`${how.dashed.slice(how.dashed.startsWith("--") ? 2 : 1)} expects <n>/<m> form`);
    d.breakScore = a.score;
    d.rewriteScore = m;
  }, { noNeg: true, hint: "<n>[/<m>]" });
  p.opt("M,find-renames", "n", "detect renames", (v, off, how) => {
    if (off) return void (d.detectRename = "none");
    const s = parseScore(v ?? "");
    if (s === null) throw bad(how.dashed === "-M" ? { ...how, dashed: "find-renames" } : how, null);
    d.renameScore = s;
    d.detectRename = "rename";
  }, { noNeg: true });
  p.flag("D,irreversible-delete", "omit the preimage for deletes", () => (d.irreversibleDelete = true));
  p.opt("C,find-copies", "n", "detect copies", (v, _off, how) => {
    const s = parseScore(v ?? "");
    if (s === null) throw bad(how, null);
    if (d.detectRename === "copy") d.copiesHarder = true;
    d.renameScore = s;
    d.detectRename = "copy";
  }, { noNeg: true });
  p.bool("find-copies-harder", "use unmodified files as source to find copies", (v) => (d.copiesHarder = v));
  p.flag("no-renames", "disable rename detection", () => (d.detectRename = "none"));
  p.bool("rename-empty", "use empty blobs as rename source", (v) => (d.renameEmpty = v));
  p.opt("follow", "merges", "continue listing the history of a file beyond renames", (v, off) => {
    if (v !== null && v !== "merges") throw fail(`invalid argument to --follow: '${v}'`);
    d.follow = off ? false : (v ?? "path");
  });
  p.call("l", "n", "limit to cheap rename/copy detection if the number of rename/copy targets exceeds this value", (v, _o, how) => {
    if (!/^-?\d+$/.test(v)) throw fail(`${how.described} expects an integer value with an optional k/m/g suffix`);
    d.renameLimit = Number(v);
  });

  p.group("Diff algorithm options");
  p.flag("minimal", "produce the smallest possible diff", () => {
    d.algorithm = "minimal";
    d.algorithmSet = true;
  });
  p.flag("w,ignore-all-space", "ignore whitespace when comparing lines", () => (d.wsAll = true));
  p.flag("b,ignore-space-change", "ignore changes in amount of whitespace", () => (d.wsChange = true));
  p.flag("ignore-space-at-eol", "ignore changes in whitespace at EOL", () => (d.wsAtEol = true));
  p.flag("ignore-cr-at-eol", "ignore carrier-return at the end of line", () => (d.wsCrAtEol = true));
  p.flag("ignore-blank-lines", "ignore changes whose lines are all blank", () => (d.ignoreBlankLines = true));
  p.str("I,ignore-matching-lines", "regex", "ignore changes whose all lines match <regex>", (v) => {
    if (v === null) d.ignoreRegex = [];
    else d.ignoreRegex.push(v);
  });
  p.bool("indent-heuristic", "heuristic to shift diff hunk boundaries for easy reading", (v) => (d.indentHeuristic = v));
  for (const a of ["patience", "histogram"] as const) {
    p.flag(a, `generate diff using the "${a} diff" algorithm`, () => {
      d.algorithm = a;
      d.algorithmSet = true;
      if (a === "patience") d.anchors = [];
    });
  }
  p.call("diff-algorithm", "algorithm", "choose a diff algorithm", (v) => {
    const a = algorithmName(v);
    if (!a) throw fail('option diff-algorithm accepts "myers", "minimal", "patience" and "histogram"');
    d.algorithm = a;
    d.algorithmSet = true;
    d.anchors = [];
  }, { noNeg: true });
  p.call("anchored", "text", 'generate diff using the "anchored diff" algorithm', (v) => {
    d.algorithm = "patience";
    d.algorithmSet = true;
    d.anchors.push(v);
  }, { noNeg: true });
  p.opt("word-diff", "mode", "show word diff, using <mode> to delimit changed words", (v) => {
    if (v === null) {
      if (d.wordDiff === "none") d.wordDiff = "plain";
    } else if (v === "plain" || v === "porcelain" || v === "none") d.wordDiff = v;
    else if (v === "color") {
      d.color = "always";
      d.wordDiff = "color";
    } else throw fail(`bad --word-diff argument: ${v}`);
  }, { noNeg: true });
  p.call("word-diff-regex", "regex", "use <regex> to decide what a word is", (v) => {
    if (d.wordDiff === "none") d.wordDiff = "plain";
    d.wordRegex = v;
    d.wordRegexSet = true;
  }, { noNeg: true });
  p.opt("color-words", "regex", "equivalent to --word-diff=color --word-diff-regex=<regex>", (v) => {
    d.color = "always";
    d.wordDiff = "color";
    if (v !== null) {
      d.wordRegex = v;
      d.wordRegexSet = true;
    }
  }, { noNeg: true });
  p.opt("color-moved", "mode", "moved lines of code are colored differently", (v, off) => {
    if (off) d.colorMoved = "no";
    else if (v === null) d.colorMoved = "zebra";
    else {
      const m = movedMode(v);
      if (!m) {
        d.repo?.ctx.error("color moved setting must be one of 'no', 'default', 'blocks', 'zebra', 'dimmed-zebra', 'plain'");
        throw fail(`bad --color-moved argument: ${v}`);
      }
      d.colorMoved = m;
    }
  });
  p.str("color-moved-ws", "mode", "how white spaces are ignored in --color-moved", (v) => {
    if (v === null) return void (d.colorMovedWs = {});
    const m = parseMovedWs(v, (x) => d.repo?.ctx.error(x));
    if (!m) throw fail(`invalid mode '${v}' in --color-moved-ws`);
    d.colorMovedWs = m;
  });

  p.group("Other diff options");
  p.opt("relative", "prefix", "when run from subdir, exclude changes outside and show relative paths", (v, off) => {
    d.relative = off ? null : (v ?? d.repo?.prefix ?? "");
  });
  p.bool("a,text", "treat all files as text", (v) => (d.text = v));
  p.bool("R", "swap two inputs, reverse the diff", (v) => (d.reverse = v), { noNeg: true });
  p.bool("exit-code", "exit with 1 if there were differences, 0 otherwise", (v) => (d.exitCode = v));
  p.bool("quiet", "disable all output of the program", (v) => (d.quiet = v));
  p.bool("ext-diff", "allow an external diff helper to be executed", (v) => (d.extDiff = v));
  p.bool("textconv", "run external text conversion filters when comparing binary files", (v) => (d.textconv = v));
  p.opt("ignore-submodules", "when", "ignore changes to submodules in the diff generation", (v) => (d.ignoreSubmodules = v === null ? "all" : submoduleIgnore(v, "--ignore-submodules")), { noNeg: true });
  p.opt("submodule", "format", "specify how differences in submodules are shown", (v) => {
    const f = submoduleFormat(v ?? "log");
    if (!f) throw fail(`failed to parse --submodule option parameter: '${v}'`);
    d.submodule = f;
  }, { noNeg: true });
  p.flag("ita-invisible-in-index", "hide 'git add -N' entries from the index", () => (d.itaInvisible = true));
  p.flag("ita-visible-in-index", "treat 'git add -N' entries as real in the index", () => (d.itaInvisible = false));
  p.call("S", "string", "look for differences that change the number of occurrences of the specified string", (v) => {
    d.pickaxe = { kind: "S", needle: v, regex: d.pickaxe?.regex ?? false, all: d.pickaxe?.all ?? false };
  });
  p.call("G", "regex", "look for differences that change the number of occurrences of the specified regex", (v) => {
    d.pickaxe = { kind: "G", needle: v, regex: d.pickaxe?.regex ?? false, all: d.pickaxe?.all ?? false };
  });
  const pick = (k: "all" | "regex") => () => {
    if (d.pickaxe) d.pickaxe[k] = true;
    else pending[k] = true;
  };
  const pending: { all?: boolean; regex?: boolean } = {};
  p.flag("pickaxe-all", "show all changes in the changeset with -S or -G", pick("all"));
  p.flag("pickaxe-regex", "treat <string> in -S as extended POSIX regular expression", pick("regex"));
  p.call("O", "file", "control the order in which files appear in the output", (v) => (d.orderFile = v));
  p.call("rotate-to", "path", "show the change in the specified path first", (v) => (d.rotateTo = v), { noNeg: true });
  p.call("skip-to", "path", "skip the output to the specified path", (v) => (d.skipTo = v), { noNeg: true });
  p.call("find-object", "object-id", "look for differences that change the number of occurrences of the specified object", (v) => {
    d.pickaxe = { kind: "object", needle: v, regex: false, all: d.pickaxe?.all ?? false };
    d.showTrees = true;
    d.recursive = true;
  }, { noNeg: true });
  p.call("diff-filter", "[(A|C|D|M|R|T|U|X|B)...[*]]", "select files by diff type", (v) => {
    const f = d.filter ?? { include: new Set<string>(), exclude: new Set<string>(), allOrNone: false };
    for (const c of v) {
      const u = c.toUpperCase();
      if (c === "*") f.allOrNone = true;
      else if (!"ACDMRTUXB".includes(u)) throw fail(`unknown change class '${c}' in --diff-filter=${v}`);
      else if (c === u) f.include.add(u);
      else f.exclude.add(u);
    }
    d.filter = f;
  }, { noNeg: true, hint: "[(A|C|D|M|R|T|U|X|B)...[*]]" });
  p.int("max-depth", "depth", "maximum tree depth to recurse", (v) => (d.maxDepth = v < 0 ? null : v), { noNeg: true });
  p.call("output", "file", "output to a specific file", (v) => (d.outputFile = v), { noNeg: true });
}

export { GitError };
