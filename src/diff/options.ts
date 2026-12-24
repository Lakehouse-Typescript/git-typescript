import type { OptTraits, Options, Spelled } from "../cli/options.js";
import type { Repository } from "../repository.js";
import type { Pathspec } from "../worktree/pathspec.js";
import { parseBool, type Config } from "../config/config.js";
import type { Oid } from "../objects/hash.js";
import { revisions } from "../revision/parse.js";
import type { BStr } from "../util/bytes.js";
import { regexProblem, usesUtf8 } from "../util/regex.js";
import { fatal, GitError } from "../util/errors.js";
import { autoColor, colorWhen, type ColorWhen } from "../util/color.js";
import type { Output } from "../util/io.js";
import { checkDiffConfig, checkMatchConfig } from "./config.js";
import type { ExternalProgram } from "./external.js";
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
export interface Pickaxe {
  /** -S */
  needle: BStr | null;
  /** -G */
  touches: BStr | null;
  /** --find-object */
  objects: Oid[];
  /** Once one file qualifies, show all. */
  all: boolean;
  /** The needle is a pattern. */
  regex: boolean;
  ignoreCase: boolean;
}

/** Which kinds of lines show their whitespace errors. */
export interface WsHighlight {
  old: boolean;
  new: boolean;
  context: boolean;
}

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
  /** --stat fills the terminal unless told a width. */
  fitTerminal = false;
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
  /** Pairs come with their letter and keep it. */
  asGiven = false;
  filter: { include: Set<string>; exclude: Set<string>; allOrNone: boolean } | null = null;
  /** Show only what changes the number of times something occurs. */
  pickaxe: Pickaxe = { needle: null, touches: null, objects: [], all: false, regex: false, ignoreCase: false };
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
  /** Whether a character may be several bytes for regular expressions. */
  utf8 = false;
  /** Given on the command line, so drivers do not override it. */
  wordRegexSet = false;
  wsErrorHighlight: WsHighlight = { old: false, new: true, context: false };
  submodule: "short" | "log" | "diff" = "short";
  /** null: ask configuration and .gitmodules per submodule. */
  ignoreSubmodules: SubmoduleIgnore | null = null;
  /** For submodules without a setting of their own. */
  submoduleDefault: SubmoduleIgnore = "untracked";
  extDiff = false;
  /** The exit code depends on what external programs say. */
  private asksPrograms = false;
  /** Blank lines only decide whether a file counts when somebody asks for the exit code. */
  private asksBlankLines = false;
  /** diff.external */
  external: ExternalProgram | null = null;
  textconv = false;
  /** --textconv was given. */
  textconvAsked = false;
  srcPrefix: BStr = "a/";
  dstPrefix: BStr = "b/";
  mnemonicPrefix = false;
  srcPrefixSet = false;
  dstPrefixSet = false;
  linePrefix: BStr = "";
  indicators = { new: "+", old: "-", context: " " };
  exitCode = false;
  quiet = false;
  /** null: plumbing default, where `git add -N` entries show in the index but count as new files. */
  itaInvisible: boolean | null = null;
  maxDepth: number | null = null;
  suppressBlankEmpty = false;
  /** Go on beyond renames; "merges" looks at each parent of a merge by itself. */
  follow: false | "path" | "merges" = false;
  /** Asked for on the command line, not by configuration. */
  followSet = false;
  output: Output | null = null;
  outputFile: BStr | null = null;
  pathspec: Pathspec | null = null;
  /** Show only the "changed" exit status, stop at the first difference. */
  quick = false;
  /** Set by the machinery when anything differed or --check found problems. */
  found: DiffFindings = { changes: false, checkFailed: false };
  /** How many patches were shown, over all comparisons made with these options. */
  patchesShown = 0;
  /** Called with the final list instead of printing it. */
  onPairs: ((pairs: DiffPair[]) => void) | null = null;

  config: Config | null;

  constructor(readonly repo: Repository | null) {
    this.config = repo?.config ?? null;
    if (repo) this.utf8 = usesUtf8(repo.ctx.env);
  }

  /** False when there is no such algorithm. */
  chooseAlgorithm(name: BStr): boolean {
    const a = algorithmName(name);
    if (a) {
      this.algorithm = a;
      this.algorithmSet = true;
    }
    return a !== null;
  }

  /** Independent copy, for running another comparison with small changes. */
  clone(): DiffOptions {
    const c = Object.assign(new DiffOptions(this.repo), this);
    c.formats = new Set(this.formats);
    c.pickaxe = { ...this.pickaxe };
    c.found = { changes: false, checkFailed: false };
    return c;
  }

  /** Whether -S, -G or --find-object leaves out files. */
  get picks(): boolean {
    return this.pickaxe.needle !== null || this.pickaxe.touches !== null || this.pickaxe.objects.length > 0;
  }

  /** Whether some changes in contents do not count. */
  get forgives(): boolean {
    return this.wsAll || this.wsChange || this.wsAtEol || this.wsCrAtEol || this.ignoreBlankLines || this.ignoreRegex.length > 0;
  }

  /** Whether only a look at the contents tells if a file counts as changed: external programs may have their own opinion. */
  get byContents(): boolean {
    return this.wsAll || this.wsChange || this.wsAtEol || this.wsCrAtEol || this.ignoreRegex.length > 0 || this.asksPrograms || this.asksBlankLines;
  }

  /** With --quiet, once the answer cannot change any more. */
  get settled(): boolean {
    return this.quick && this.found.changes && !this.filter && !this.picks && !this.forgives && !(this.asksPrograms && this.hasPrograms);
  }

  private get hasPrograms(): boolean {
    return this.external !== null || !!this.repo?.ctx.env["GIT_EXTERNAL_DIFF"] || !!this.config?.entries.some((e) => e.key.startsWith("diff.") && e.key.endsWith(".command"));
  }

  has(f: DiffFormat): boolean {
    return this.formats.has(f);
  }
  addFormat(f: DiffFormat): void {
    // The ones that go with no other format do not go with -s either.
    if (f !== "name-only" && f !== "name-status" && f !== "check") this.formats.delete("no-output");
    this.formats.add(f);
  }
  /** Whether output needs file contents. */
  get wantsPatch(): boolean {
    return this.formats.has("patch");
  }

  /** Settings about which lines belong together. */
  loadMatchConfig(c: Config): void {
    this.config = c;
    checkMatchConfig(c);
    this.indentHeuristic = c.bool("diff.indentheuristic", true);
    const name = c.get("diff.algorithm");
    if (name !== null) this.algorithm = algorithmName(name) ?? this.algorithm;
  }

  /** Settings that plumbing honours too. */
  loadBasicConfig(c: Config, porcelain = false): void {
    this.config = c;
    checkDiffConfig(c, porcelain);
    const limit = c.int("diff.renamelimit");
    if (limit !== null) this.renameLimit = limit;
    this.suppressBlankEmpty = c.bool("diff.suppressblankempty", false);
    this.indentHeuristic = c.bool("diff.indentheuristic", true);
    const h = wsHighlight(c.get("diff.wserrorhighlight") ?? "default");
    if (typeof h !== "number") this.wsErrorHighlight = h;
    const d = c.get("diff.dirstat");
    if (d !== null) for (const m of parseDirstat(this, d)) this.repo?.ctx.warning(`Found errors in 'diff.dirstat' config variable:\n${m}`);
  }

  /** Settings for the commands people use directly: diff, log, show, format-patch. `plain`: for output without colors. */
  loadUiConfig(c: Config, plain = false): void {
    this.loadBasicConfig(c, true);
    this.fitTerminal = true;
    const ig = c.get("diff.ignoresubmodules");
    if (ig !== null) this.submoduleDefault = submoduleIgnore(ig);
    if (!plain) this.loadColorConfig(c);
    const ren = c.entry("diff.renames");
    this.detectRename = !ren ? "rename" : /^cop(y|ies)$/i.test(ren.value ?? "") ? "copy" : c.bool("diff.renames") ? "rename" : "none";
    const ctxLines = c.int("diff.context");
    if (ctxLines !== null) this.context = ctxLines;
    const inter = c.int("diff.interhunkcontext");
    if (inter !== null) this.interHunk = inter;
    const alg = c.get("diff.algorithm");
    if (alg !== null) this.algorithm = algorithmName(alg) ?? this.algorithm;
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
    if (c.bool("diff.relative", false) && this.repo) this.relative = this.repo.prefix;
    this.extDiff = true;
    const program = c.get("diff.external");
    if (program !== null) this.external = { command: program, trustExitCode: c.bool("diff.trustexitcode", false) };
    this.textconv = true;
    this.itaInvisible = true;
    this.loadPrefixConfig(c);
  }
  loadColorConfig(c: Config): void {
    // "diff.color" is an older name.
    const ui = c.entries.filter((e) => e.key === "color.diff" || e.key === "diff.color").pop() ?? c.entry("color.ui");
    if (ui) this.color = colorWhen(ui.value, ui.key);
  }
  /** With diff.mnemonicPrefix, name the sides for what they are: index, worktree, commit, object, 1, 2. */
  nameSides(from: "i" | "c" | "o" | "1", to: "w" | "i" | "2"): void {
    if (!this.mnemonicPrefix) return;
    if (!this.srcPrefixSet) this.srcPrefix = `${from}/`;
    if (!this.dstPrefixSet) this.dstPrefix = `${to}/`;
  }

  private loadPrefixConfig(c: Config): void {
    if (c.bool("diff.noprefix", false)) {
      this.srcPrefix = this.dstPrefix = "";
      this.srcPrefixSet = this.dstPrefixSet = true;
    } else if (c.bool("diff.mnemonicprefix", false)) this.mnemonicPrefix = true;
    else {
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
    const { needle, touches, objects, all, regex } = this.pickaxe;
    if (Number(needle !== null) + Number(touches !== null) + Number(objects.length > 0) > 1) throw fatal("options '-G', '-S', and '--find-object' cannot be used together");
    if (touches !== null && regex) throw fatal("options '-G' and '--pickaxe-regex' cannot be used together, use '--pickaxe-regex' with '-S'");
    if (all && objects.length) throw fatal("options '--pickaxe-all' and '--find-object' cannot be used together, use '--pickaxe-all' with '-G' and '-S'");
    if (this.copiesHarder) this.detectRename = "copy";
    if (["numstat", "stat", "shortstat", "dirstat", "summary", "check", "patch"].some((f) => this.formats.has(f as DiffFormat))) this.recursive = true;
    if (this.picks) this.recursive = true;
    if (this.quiet) {
      this.formats.clear();
      this.formats.add("no-output");
      this.exitCode = true;
      this.quick = true;
    }
    this.asksPrograms = this.exitCode && this.extDiff;
    this.asksBlankLines = this.exitCode && this.ignoreBlankLines;
    if (this.maxDepth !== null && this.pathspec?.items.some((it) => !it.literal && it.lead !== it.match)) throw fatal("max-depth cannot be used with wildcard pathspecs");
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
export function submoduleIgnore(v: BStr): SubmoduleIgnore {
  if (v === "none" || v === "untracked" || v === "dirty" || v === "all") return v;
  throw fatal(`bad --ignore-submodules argument: ${v}`);
}
function submoduleFormat(v: BStr): DiffOptions["submodule"] | null {
  return v === "log" || v === "short" || v === "diff" ? v : null;
}
export function movedMode(v: BStr): MovedMode | null {
  const on = parseBool(v);
  if (on !== null) return on ? "zebra" : "no";
  if (v === "default") return "zebra";
  return v === "plain" || v === "blocks" || v === "zebra" || v === "dimmed-zebra" ? v : v === "dimmed_zebra" ? "dimmed-zebra" : null;
}
/** Null, after reporting what is wrong, when some part is not understood. */
export function parseMovedWs(v: BStr, report: (problem: string) => void): MovedWs | null {
  let o: MovedWs = {};
  let bad = false;
  for (const w of v.split(",").map((x) => x.trim())) {
    if (w === "no") {
      o = {};
      bad = false;
    } else if (w === "ignore-space-change") o.change = true;
    else if (w === "ignore-space-at-eol") o.atEol = true;
    else if (w === "ignore-all-space") o.all = true;
    else if (w === "allow-indentation-change") o.indentation = true;
    else {
      report(`unknown color-moved-ws mode '${w}', possible values are 'ignore-space-change', 'ignore-space-at-eol', 'ignore-all-space', 'allow-indentation-change'`);
      bad = true;
    }
  }
  if (o.indentation && (o.all || o.atEol || o.change)) {
    report("color-moved-ws: allow-indentation-change cannot be combined with other whitespace modes");
    bad = true;
  }
  return bad ? null : o;
}
/** Kinds of lines to highlight, or the position of the first part that is not understood. */
export function wsHighlight(v: BStr): WsHighlight | number {
  const h: WsHighlight = { old: false, new: false, context: false };
  let at = 0;
  for (const w of v.split(",")) {
    if (w === "none") Object.assign(h, { old: false, new: false, context: false });
    else if (w === "default") Object.assign(h, { old: false, new: true, context: false });
    else if (w === "all") Object.assign(h, { old: true, new: true, context: true });
    else if (w === "old" || w === "new" || w === "context") h[w] = true;
    else if (w !== "") return at;
    at += w.length + 1;
  }
  return h;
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
  p.group("Diff output format options");
  p.flag("p,patch", "generate patch", () => d.addFormat("patch"));
  p.bool("s,no-patch", "suppress diff output", (v) => {
    d.formats.clear();
    d.formats.add(v ? "no-output" : "patch");
  });
  p.flag("u", "generate patch", () => d.addFormat("patch"));
  p.opt("U,unified", "n", "generate diffs with <n> lines context", (v, _off, how) => {
    if (v !== null) {
      if (!/^\s*[+-]?\d+$|^$/.test(v)) throw fail(`${how.dashed.replace("-U", "--unified")} expects a numerical value`);
      if (Number(v) < 0) throw fail(`${how.dashed.replace("-U", "--unified")} expects a non-negative integer`);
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
  const dirstat = (lead: BStr) => (v: BStr | null) => {
    d.addFormat("dirstat");
    const e = parseDirstat(d, lead + (v ?? ""));
    if (e.length) throw fatal(`Failed to parse --dirstat/-X option parameter:\n${e.join("")}`);
  };
  p.opt("X,dirstat", "params", "output the distribution of relative amount of changes for each sub-directory", dirstat(""), { noNeg: true, hint: "<param1>,<param2>..." });
  p.flag("cumulative", "synonym for --dirstat=cumulative", () => dirstat("cumulative")(null));
  p.opt("dirstat-by-file", "params", "synonym for --dirstat=files,<param1>,<param2>...", dirstat("files,"), { noNeg: true, hint: "<param1>,<param2>..." });
  p.flag("check", "warn if changes introduce conflict markers or whitespace errors", () => d.addFormat("check"));
  p.flag("summary", "condensed summary such as creations, renames and mode changes", () => d.addFormat("summary"));
  p.flag("name-only", "show only names of changed files", () => d.addFormat("name-only"));
  p.flag("name-status", "show only names and status of changed files", () => d.addFormat("name-status"));
  p.opt("stat", "width", "generate diffstat", (v) => {
    if (v !== null) {
      const m = /^([+-]?\d*)(?:,([+-]?\d*)(?:,([+-]?\d*))?)?$/.exec(v);
      if (!m) throw fail(`invalid --stat value: ${v}`);
      const [width, name, count] = [m[1], m[2], m[3]].map((n) => (n === undefined ? undefined : Number(n)));
      d.statWidth = Math.max(0, width!);
      if (name !== undefined) d.statNameWidth = Math.max(0, name);
      if (count !== undefined) d.statCount = count;
    }
    d.addFormat("stat");
  }, { noNeg: true, hint: "<width>[,<name-width>[,<count>]]" });
  const width = (key: "statWidth" | "statNameWidth" | "statGraphWidth" | "statCount", name: string) => (v: BStr, _o: boolean): void => {
    if (!/^[+-]?\d+$|^$/.test(v)) throw fail(`${name} expects a numerical value`);
    d[key] = key === "statCount" ? Number(v) : Math.max(0, Number(v));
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
  p.color("show colored diff", (when) => (d.color = when));
  p.call("ws-error-highlight", "kind", "highlight whitespace errors in the 'context', 'old' or 'new' lines in the diff", (v) => {
    const h = wsHighlight(v);
    if (typeof h === "number") throw fail(`unknown value after ws-error-highlight=${v.slice(0, h)}`);
    d.wsErrorHighlight = h;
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
    d.srcPrefixSet = true;
  }, { noNeg: true });
  p.call("dst-prefix", "prefix", "show the given destination prefix instead of \"b/\"", (v) => {
    d.dstPrefix = v;
    d.dstPrefixSet = true;
  }, { noNeg: true });
  p.call("line-prefix", "prefix", "prepend an additional prefix to every line of output", (v) => (d.linePrefix = v), { noNeg: true });
  p.flag("no-prefix", "do not show any source or destination prefix", () => {
    d.srcPrefix = d.dstPrefix = "";
    d.srcPrefixSet = d.dstPrefixSet = true;
  });
  p.flag("default-prefix", "use default prefixes a/ and b/", () => {
    d.srcPrefix = "a/";
    d.dstPrefix = "b/";
    d.mnemonicPrefix = false;
    d.srcPrefixSet = d.dstPrefixSet = true;
  });
  p.int("inter-hunk-context", "n", "show context between diff hunks up to the specified number of lines", (v) => (d.interHunk = v), { noNeg: true, unsigned: true });
  for (const [k, what] of [["new", "a new line instead of '+'"], ["old", "an old line instead of '-'"], ["context", "a context instead of ' '"]] as const) {
    p.call(`output-indicator-${k}`, "char", `specify the character to indicate ${what}`, (v, _o, how) => {
      if (v.length !== 1) throw fail(`${how.dashed.slice(2)} expects a character, got '${v}'`);
      d.indicators[k] = v;
    }, { noNeg: true });
  }

  p.group("Diff rename options");
  p.opt("B,break-rewrites", "n", "break complete rewrite changes into pairs of delete and create", (v) => {
    const a = scorePrefix(v ?? "")!;
    let rest = a.rest;
    let m = 0;
    if (rest.startsWith("/")) {
      const b = scorePrefix(rest.slice(1))!;
      m = b.score;
      rest = b.rest;
    }
    if (rest !== "") throw fail("break-rewrites expects <n>/<m> form");
    d.breakScore = a.score;
    d.rewriteScore = m;
  }, { noNeg: true, hint: "<n>[/<m>]" });
  p.opt("M,find-renames", "n", "detect renames", (v, off) => {
    if (off) return void (d.detectRename = "none");
    const s = parseScore(v ?? "");
    if (s === null) throw fail("invalid argument to find-renames");
    d.renameScore = s;
    d.detectRename = "rename";
  }, { noNeg: true });
  p.flag("D,irreversible-delete", "omit the preimage for deletes", () => (d.irreversibleDelete = true));
  p.opt("C,find-copies", "n", "detect copies", (v) => {
    const s = parseScore(v ?? "");
    if (s === null) throw fail("invalid argument to find-copies");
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
    d.followSet = true;
  });
  p.int("l", "n", "limit to cheap rename/copy detection if the number of rename/copy targets exceeds this value", (v) => (d.renameLimit = v));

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
    else {
      if (regexProblem(v, { extended: true, utf8: d.utf8 }) !== null) throw fail(`invalid regex given to -I: '${v}'`);
      d.ignoreRegex.push(v);
    }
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
    if (!d.chooseAlgorithm(v)) throw fail('option diff-algorithm accepts "myers", "minimal", "patience" and "histogram"');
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
        p.complain("color moved setting must be one of 'no', 'default', 'blocks', 'zebra', 'dimmed-zebra', 'plain'");
        throw fail(`bad --color-moved argument: ${v}`);
      }
      d.colorMoved = m;
    }
  });
  p.str("color-moved-ws", "mode", "how white spaces are ignored in --color-moved", (v) => {
    if (v === null) return void (d.colorMovedWs = {});
    const m = parseMovedWs(v, (x) => p.complain(x));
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
  p.bool("textconv", "run external text conversion filters when comparing binary files", (v) => (d.textconv = d.textconvAsked = v));
  p.opt("ignore-submodules", "when", "ignore changes to submodules in the diff generation", (v) => (d.ignoreSubmodules = v === null ? "all" : submoduleIgnore(v)), { noNeg: true });
  p.opt("submodule", "format", "specify how differences in submodules are shown", (v) => {
    const f = submoduleFormat(v ?? "log");
    if (!f) throw fail(`failed to parse --submodule option parameter: '${v}'`);
    d.submodule = f;
  }, { noNeg: true });
  p.flag("ita-invisible-in-index", "hide 'git add -N' entries from the index", () => (d.itaInvisible = true));
  p.flag("ita-visible-in-index", "treat 'git add -N' entries as real in the index", () => (d.itaInvisible = false));
  const nonEmpty = (v: BStr, how: Spelled): BStr => {
    if (v === "") throw fail(`${how.dashed} requires a non-empty argument`);
    return v;
  };
  p.call("S", "string", "look for differences that change the number of occurrences of the specified string", (v, _o, how) => (d.pickaxe.needle = nonEmpty(v, how)));
  p.call("G", "regex", "look for differences that change the number of occurrences of the specified regex", (v, _o, how) => (d.pickaxe.touches = nonEmpty(v, how)));
  p.flag("pickaxe-all", "show all changes in the changeset with -S or -G", () => (d.pickaxe.all = true));
  p.flag("pickaxe-regex", "treat <string> in -S as extended POSIX regular expression", () => (d.pickaxe.regex = true));
  p.call("O", "file", "control the order in which files appear in the output", (v) => (d.orderFile = v || null));
  p.call("rotate-to", "path", "show the change in the specified path first", (v) => (d.rotateTo = v), { noNeg: true });
  p.call("skip-to", "path", "skip the output to the specified path", (v) => (d.skipTo = v), { noNeg: true });
  p.call("find-object", "object-id", "look for differences that change the number of occurrences of the specified object", (v) => {
    if (!d.repo) throw fail("--find-object requires a git repository");
    const oid = revisions(d.repo).find(v, { quiet: true })?.oid;
    if (!oid) throw fail(`unable to resolve '${v}'`);
    d.pickaxe.objects.push(oid);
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
  p.call("max-depth", "depth", "maximum tree depth to recurse", (v) => {
    if (!/^[+-]?\d+$/.test(v)) throw fail(`invalid value for '--max-depth': '${v}'`);
    d.maxDepth = Number(v) < 0 ? null : Number(v);
    d.recursive = true;
  }, { noNeg: true });
  p.call("output", "file", "output to a specific file", (v) => (d.outputFile = v), { noNeg: true });
}

export { GitError };
