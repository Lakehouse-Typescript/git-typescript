import { Blamer, joined } from "../blame/blamer.js";
import { Versions, type Draft } from "../blame/history.js";
import { ignoredCommits } from "../blame/ignored.js";
import { FinalText } from "../blame/moves.js";
import { Report, type ReportOptions } from "../blame/report.js";
import { Texts } from "../blame/text.js";
import { draftOf, soleCommit, splitWords, type Word } from "../blame/start.js";
import type { Invocation } from "../cli/command.js";
import { Options, USAGE as USAGE_STATUS } from "../cli/options.js";
import { expandUser, missingValue } from "../config/config.js";
import { DriverSet } from "../diff/driver.js";
import { joinRanges, LineRangeReader, type LineRange } from "../diff/line-range.js";
import { DiffOptions } from "../diff/options.js";
import type { ShowContext } from "../diff/output.js";
import { lineOptions } from "../diff/pickaxe.js";
import type { Oid } from "../objects/hash.js";
import type { CommitNode, Repository } from "../repository.js";
import { outputEncoding } from "../revision/pretty.js";
import { RevisionQuery } from "../revision/rev-list.js";
import type { Entry as Walked } from "../revision/walk.js";
import { splitLines, unbin, type BStr } from "../util/bytes.js";
import { parseColor } from "../util/color.js";
import { approxidate, parseDateMode, type DateMode } from "../util/date.js";
import { ExitError, fatal } from "../util/errors.js";
import { readText } from "../util/fsutil.js";
import { Progress } from "../util/progress.js";
import { usesUtf8 } from "../util/regex.js";
import { WorkTree } from "../worktree/worktree.js";

const usage = (name: string): string[] => [`git ${name} [<options>] [<rev-opts>] [<rev>] [--] <file>`, "", "<rev-opts> are documented in git-rev-list(1)"];
const MOVED_LEAST = 20;
const COPIED_LEAST = 40;
const REPEATED = "\x1b[36m";
const AGES = "blue,12 month ago,white,1 month ago,red";

export const blame = (c: Invocation): number => run(c, "blame");
export const annotate = (c: Invocation): number => run(c, "annotate");

interface Settings extends ReportOptions {
  showRoot: boolean;
  ignoreFiles: BStr[];
  coloring: "repeated" | "age" | null;
}

function fromConfig(repo: Repository): Settings {
  const { config, ctx } = repo;
  const o: Settings = {
    blankBoundary: config.bool("blame.blankboundary", false),
    showEmail: config.bool("blame.showemail", false),
    showRoot: config.bool("blame.showroot", false),
    showName: false, showNumber: false, showScore: false, terse: false, rawTime: false, annotate: false, digits: null,
    date: dateMode(config.get("blame.date") ?? "iso"),
    encoding: outputEncoding(repo),
    markIgnored: config.bool("blame.markignoredlines", false),
    markUnblamable: config.bool("blame.markunblamablelines", false),
    repeated: null, ages: null, coloring: null, ignoreFiles: [],
  };
  for (const e of config.all("blame.ignorerevsfile")) {
    if (e.value === null) throw missingValue(e);
    o.ignoreFiles.push(expandUser(e.value, ctx));
  }
  const how = config.get("blame.coloring");
  if (how === "repeatedLines") o.coloring = "repeated";
  else if (how === "highlightRecent") o.coloring = "age";
  else if (how !== null && how !== "none") ctx.warning(`invalid value for 'blame.coloring': '${how}'`);
  return o;
}

function dateMode(v: BStr): DateMode {
  const m = parseDateMode(v);
  if (!m) throw fatal(`unknown date format ${v}`);
  return m;
}

/** "color,date,color,...,color": each color is for lines older than the date after it. */
function ages(repo: Repository): NonNullable<ReportOptions["ages"]> {
  const { ctx, config } = repo;
  const words = (config.get("color.blame.highlightrecent") ?? AGES).split(",");
  const out: NonNullable<ReportOptions["ages"]> = [];
  for (let i = 0; i < words.length; i += 2) {
    const color = parseColor(words[i]!);
    if (color === null) {
      ctx.error(`invalid color value: ${words[i]!}`);
      throw fatal(`expecting a color: ${words[i]!}`);
    }
    const until = words[i + 1];
    out.push({ color, until: until === undefined ? Infinity : approxidate(until, ctx.clock).time });
  }
  if (words.length % 2 === 0) throw fatal("must end with a color");
  return out;
}

function repeatedColor({ config, ctx }: Repository): BStr {
  const e = config.entry("color.blame.repeatedlines");
  if (!e) return REPEATED;
  if (e.value === null) {
    ctx.warning("missing value for 'color.blame.repeatedLines'");
    return REPEATED;
  }
  const color = parseColor(e.value);
  if (color === null) {
    ctx.error(`invalid color value: ${e.value}`);
    ctx.warning(`invalid value for 'color.blame.repeatedLines': '${e.value}'`);
  }
  return color ?? REPEATED;
}

function run(c: Invocation, name: "blame" | "annotate"): number {
  const { ctx, repo } = c;
  const { config } = repo;
  const diff = new DiffOptions(repo);
  diff.loadMatchConfig(config);
  const o = fromConfig(repo);
  o.annotate = name === "annotate";
  const recent = ages(repo);
  const repeated = repeatedColor(repo);

  let format = "table" as "table" | "porcelain" | "lines" | "incremental";
  let stats = false;
  let showProgress: boolean | null = null;
  let grafts: BStr | null = null;
  let contents: BStr | null = null;
  let moves: number | null = null;
  let copies: { least: number; depth: number } | null = null;
  let abbrev: number | null = null;
  const ranges: BStr[] = [];
  let ignore: BStr[] = [];
  const p = new Options(ctx, usage(name))
    .bool("incremental", "show blame entries as we find them, incrementally", (v) => (format = v ? "incremental" : "table"))
    .bool("b", "do not show object names of boundary commits (Default: off)", (v) => (o.blankBoundary = v))
    .bool("root", "do not treat root commits as boundaries (Default: off)", (v) => (o.showRoot = v))
    .bool("show-stats", "show work cost statistics", (v) => (stats = v))
    .bool("progress", "force progress reporting", (v) => (showProgress = v))
    .bool("score-debug", "show output score for blame entries", (v) => (o.showScore = v))
    .bool("f,show-name", "show original filename (Default: auto)", (v) => (o.showName = v))
    .bool("n,show-number", "show original linenumber (Default: off)", (v) => (o.showNumber = v))
    .bool("p,porcelain", "show in a format designed for machine consumption", (v) => (format = v ? "porcelain" : "table"))
    .bool("line-porcelain", "show porcelain format with per-line commit information", (v) => (format = v ? "lines" : "table"))
    .bool("c", "use the same output mode as git-annotate (Default: off)", (v) => (o.annotate = v))
    .bool("t", "show raw timestamp (Default: off)", (v) => (o.rawTime = v))
    .bool("l", "show long commit SHA1 (Default: off)", (v) => (abbrev = v ? repo.algo.hexsz : null))
    .bool("s", "suppress author name and timestamp (Default: off)", (v) => (o.terse = v))
    .bool("e,show-email", "show author email instead of name (Default: off)", (v) => (o.showEmail = v))
    .bool("w", "ignore whitespace differences", (v) => (diff.wsAll = v))
    .call("diff-algorithm", "algorithm", "choose a diff algorithm", (v) => {
      if (!diff.chooseAlgorithm(v)) throw p.fail('option diff-algorithm accepts "myers", "minimal", "patience" and "histogram"');
    }, { noNeg: true })
    .str("ignore-rev", "rev", "ignore <rev> when blaming", (v) => (ignore = v === null ? [] : [...ignore, v]))
    .str("ignore-revs-file", "file", "ignore revisions from <file>", (v) => o.ignoreFiles.push(v ?? ""))
    .bool("color-lines", "color redundant metadata from previous line differently", (v) => (o.repeated = v ? repeated : null))
    .bool("color-by-age", "color lines by age", (v) => (o.ages = v ? recent : null))
    .bool("minimal", "spend extra cycles to find a better match", (v) => diff.chooseAlgorithm(v ? "minimal" : "myers"), { hidden: true })
    .call("S", "file", "use revisions from <file> instead of calling git-rev-list", (v) => (grafts = v))
    .str("contents", "file", "use <file>'s contents as the final image", (v) => (contents = v))
    .opt("C", "score", "find line copies within and across files", (v) => {
      copies = { depth: Math.min((copies?.depth ?? 0) + 1, 3), least: leading(v) || (copies?.least ?? COPIED_LEAST) };
    }, { noNeg: true })
    .opt("M", "score", "find line movements within and across files", (v) => (moves = leading(v) || (moves ?? MOVED_LEAST)), { noNeg: true })
    .call("L", "range", "process only line range <start>,<end> or function :<funcname>", (v) => ranges.push(v))
    .abbrev((n) => (abbrev = n));
  const args = p.parse(c.args, { keepDashDash: true, keepUnknown: true });

  // Options about revisions count in the order given, so here only their length matters.
  const measure = new RevisionQuery(repo, { diff: new DiffOptions(repo), objects: true });
  const others = new DiffOptions(repo);
  others.textconv = true;
  others.indentHeuristic = diff.indentHeuristic;
  const words: Word[] = [];
  let reverse = false;
  let after: BStr[] | null = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") {
      after = args.slice(i + 1);
      break;
    }
    const name = !a.startsWith("-") || a === "-";
    if (a === "--reverse") {
      reverse = true;
      continue;
    }
    const last = name ? i : a === "--exclude-promisor-objects" ? -1 : measure.option(args, i);
    if (last < 0) throw p.usageError(`unknown option \`${a}'`);
    words.push(...args.slice(i, last + 1).map((text) => ({ text, name })));
    i = last;
  }
  if (showProgress && format !== "table") throw fatal("--progress can't be used with --incremental or porcelain formats");
  const named = splitWords(repo, words, after);
  if (!named) throw p.usageError();
  const query = RevisionQuery.parse(repo, [...named.revs.filter((r) => r !== "-"), "--"], { diff: others, objects: true, fallback: repo.bare && contents === null ? "HEAD" : undefined });
  diff.textconv = others.textconv;
  diff.indentHeuristic = others.indentHeuristic;
  if (name === "annotate") o.date = dateMode("iso");
  else if (query.log.date) o.date = query.log.date;
  if (query.log.encoding !== undefined) o.encoding = query.log.encoding || null;
  o.digits = abbrev === 0 ? repo.algo.hexsz : abbrev;
  if (o.repeated === null && o.ages === null) {
    if (o.coloring === "repeated") o.repeated = repeated;
    else if (o.coloring === "age") o.ages = recent;
  }
  const path = repo.workTree === null ? named.path : repo.tryRepoPath(named.path);
  if (path === null) repo.refuseLost(named.path);
  if (path === null) throw fatal(`'${named.path}' is outside repository at '${repo.workTree}'`);
  if (grafts !== null) {
    const text = readText(ctx.fs, ctx.abs(grafts));
    if (text === null) throw fatal(`reading graft file '${grafts}' failed: No such file or directory`);
    repo.addGrafts(text);
  }
  const only = reverse && !query.exclude.length && query.include.length === 1 ? query.include[0]! : null;
  if (only) query.rangeFromOnly();
  const left = new Set(query.exclude.map((it) => it.oid));
  const tip = soleCommit(repo, only ? [only] : query.items.filter((it) => left.has(it.oid) === reverse), reverse);
  if (reverse && contents !== null) throw fatal("--contents and --reverse do not blend well.");
  if (reverse && !tip) throw fatal("No commit to dig up from?");
  const ignored = ignoredCommits(repo, o.ignoreFiles, ignore);
  let draft: Draft | null = null;
  if (!tip || contents !== null) {
    if (contents === null) repo.requireWorkTree();
    repo.usesIndex = true;
    draft = draftOf(repo, path, contents, tip?.oid ?? null, diff);
  }
  const start = draft?.node ?? repo.node(tip!.oid);
  if (!tip) for (const oid of start.parents) query.addObject(oid, "HEAD", false);

  const { firstParent, since } = query.settings;
  if (!reverse) query.settings.since = null;
  const reach = reverse || query.exclude.length ? reachable(query) : null;
  const within = reach && new Set(reach.map((n) => n.oid));
  const isBoundary = (n: CommitNode): boolean =>
    n !== draft?.node && ((within !== null && !within.has(n.oid)) || (since !== null && n.date < since) || (!o.showRoot && !n.parents.length));
  const parents = reverse
    ? firstParent ? chain(repo, query, start.oid) : childrenOf(reach!)
    : (n: CommitNode): CommitNode[] => (isBoundary(n) ? [] : (firstParent ? n.parents.slice(0, 1) : n.parents).map((oid) => repo.node(oid, n.oid)));

  const cx: ShowContext = { out: ctx.stdout, wt: repo.workTree === null ? null : new WorkTree(repo) };
  const versions = new Versions(repo, cx, draft);
  const texts = new Texts(diff, cx, draft);
  const top = draft ? versions.make(start, path, draft.mode, repo.odb.hash("blob", unbin(draft.text))) : versions.at(start, path);
  if (!top) throw fatal(`no such path ${path} in ${tip!.name}`);
  const lines = draft ? splitLines(draft.text) : texts.of(top);
  texts.drop(top);
  const text = new FinalText(lines);
  const blamer = new Blamer(text, { xdiff: lineOptions(diff), moves: copies ? (moves ?? MOVED_LEAST) : moves, copies, parents, reverse, ignored }, versions, texts);
  const wanted = readRanges(name, ranges, lines, path, repo, cx);

  const report = new Report(repo, o, ctx.stdout, draft, isBoundary);
  const total = wanted.reduce((n, r) => n + r.to - r.from, 0);
  const progress = format === "table" && (showProgress ?? ctx.stderr.isTTY) ? Progress.delayed(ctx, "Blaming lines", total) : null;
  let done = 0;
  for (const e of blamer.run(top, wanted)) {
    done += e.count;
    progress?.update(done);
    if (format === "incremental") report.tell(e);
  }
  progress?.stop();
  if (format === "incremental") return 0;
  const entries = joined(blamer.done);
  if (format === "table") report.table(entries, text, path);
  else report.porcelain(entries, lines, format === "lines");
  if (stats) ctx.out(`num read blob: ${texts.reads}\nnum get patch: ${blamer.stats.patches}\nnum commits: ${blamer.stats.commits}\n`);
  return 0;
}

/** The commits that are left when some are excluded. */
function reachable(query: RevisionQuery): CommitNode[] {
  let found: Walked[] = [];
  query.settings.limited = true;
  query.settings.maxCount = -1;
  query.extraHooks = { collected: (list) => ((found = list), []) };
  for (const _ of query.walk());
  return found.map((e) => e.node);
}

/** Children along the first parents of the last commit. */
function chain(repo: Repository, query: RevisionQuery, start: Oid): (n: CommitNode) => CommitNode[] {
  const left = new Set(query.exclude.map((it) => it.oid));
  const last = soleCommit(repo, query.include.filter((it) => !left.has(it.oid)), false);
  if (!last) throw fatal("--reverse and --first-parent together require specified latest commit");
  const child = new Map<Oid, CommitNode>();
  for (let c = repo.node(last.oid); c.oid !== start; ) {
    const [p] = c.parents;
    if (p === undefined) throw fatal("--reverse --first-parent together require range along first-parent chain");
    child.set(p, c);
    c = repo.node(p);
  }
  return (n) => {
    const c = child.get(n.oid);
    return c ? [c] : [];
  };
}

/** Children, oldest first. */
function childrenOf(list: readonly CommitNode[]): (n: CommitNode) => CommitNode[] {
  const children = new Map<Oid, CommitNode[]>();
  for (const c of list.toReversed()) {
    for (const p of c.parents) {
      const l = children.get(p);
      if (l) l.push(c);
      else children.set(p, [c]);
    }
  }
  return (n) => children.get(n.oid) ?? [];
}

function readRanges(name: string, specs: readonly BStr[], lines: readonly BStr[], path: BStr, repo: Repository, cx: ShowContext): LineRange[] {
  if (!specs.length) return lines.length ? [{ from: 0, to: lines.length }] : [];
  const reader = new LineRangeReader(lines, DriverSet.of(repo, cx).forPath(path).func, usesUtf8(repo.ctx.env));
  let anchor = 1;
  const list = specs.map((spec) => {
    const r = reader.read(spec, anchor);
    if (!r) {
      repo.ctx.err(`usage: ${usage(name)[0]!}\n`);
      throw new ExitError(USAGE_STATUS);
    }
    if (r.from >= lines.length) throw fatal(`file ${path} has only ${lines.length} line${lines.length === 1 ? "" : "s"}`);
    anchor = r.to + 1;
    return r;
  });
  return joinRanges(list);
}

/** The number a value starts with; 0 when it has none. */
const leading = (v: BStr | null): number => Number(/^[ \t]*(\d+)/.exec(v ?? "")?.[1] ?? 0);
