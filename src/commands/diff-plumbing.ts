import type { Invocation } from "../cli/command.js";
import { isUsageRequest, Options, USAGE } from "../cli/options.js";
import type { Context } from "../context.js";
import { showCombinedFile } from "../diff/combined.js";
import { showCommitDiff } from "../diff/commit-diff.js";
import { diffFiles as compareFiles, diffTreeIndex, diffTrees, side } from "../diff/compare.js";
import { addDiffOptions, DiffOptions } from "../diff/options.js";
import { diffStatus, showDiff, warnRenameLimit, type ShowContext } from "../diff/output.js";
import { diffcore } from "../diff/diffcore.js";
import { prepareDiff, runDiff } from "../diff/run.js";
import type { DiffPair, DiffSide, DiffStatus } from "../diff/types.js";
import type { HashAlgo, Oid } from "../objects/hash.js";
import { S_IFDIR } from "../platform/types.js";
import type { Repository } from "../repository.js";
import { FileFollower } from "../revision/follow.js";
import { mergeBases } from "../revision/graph.js";
import { Decorations, decorationFilter } from "../revision/decorations.js";
import { LogPrinter } from "../revision/log-print.js";
import { parsePretty } from "../revision/pretty.js";
import { RevisionQuery } from "../revision/rev-list.js";
import type { BStr } from "../util/bytes.js";
import { ExitError, fatal } from "../util/errors.js";
import { COMMON_DIFF_HELP, completeDiffOptions } from "./diff-usage.js";

const FILES_USAGE = `usage: git diff-files [-q] [-0 | -1 | -2 | -3 | -c | --cc] [<common-diff-options>] [<path>...]
${COMMON_DIFF_HELP}
`;
const INDEX_USAGE = `usage: git diff-index [-m] [--cached] [--merge-base] [<common-diff-options>] <tree-ish> [<path>...]
${COMMON_DIFF_HELP}
`;
const TREE_USAGE = `usage: git diff-tree [--stdin] [-m] [-s] [-v] [--no-commit-id] [--pretty]
              [-t] [-r] [-c | --cc] [--combined-all-paths] [--root] [--merge-base]
              [<common-diff-options>] <tree-ish> [<tree-ish>] [<path>...]

  -r            diff recursively
  -c            show combined diff for merge commits
  --cc          show combined diff for merge commits removing uninteresting hunks
  --combined-all-paths
                show name of file in all parents for combined diffs
  --root        include the initial commit as diff against /dev/null
${COMMON_DIFF_HELP}
`;

function usage(ctx: Context, text: string): ExitError {
  ctx.err(text);
  return new ExitError(USAGE);
}

/** Read the arguments; `own` takes the options that only this command knows. */
function parseAll(c: Invocation, d: DiffOptions, text: string, own: (a: BStr) => boolean): RevisionQuery {
  const { ctx, repo } = c;
  if (isUsageRequest(c.args)) {
    ctx.out(text);
    throw new ExitError(0);
  }
  completeDiffOptions(c);
  d.loadBasicConfig(repo.config);
  let strange = false;
  const q = new RevisionQuery(repo, {
    diff: d,
    objects: true,
    still: true,
    own,
    unknown: () => {
      strange = true;
      return 1;
    },
  });
  q.parse(c.args);
  if (strange) throw usage(ctx, text);
  if (q.log.recursive) d.recursive = true;
  if (q.log.showTrees) d.showTrees = true;
  if (q.log.mergePatch !== "none" && d.formats.size === 0 && (q.log.mergeDiff === "dense" || text !== TREE_USAGE)) d.formats.add("patch");
  if (d.formats.size === 0) d.formats.add("raw");
  return q;
}

/** For comparisons that show some files against two versions at once. */
export function combiner(d: DiffOptions, cx: ShowContext, dense: boolean) {
  return (two: DiffSide, sides: DiffSide[]): void => {
    if (d.relative === null || two.path.startsWith(d.relative)) showCombinedFile(two, sides, d, { ...cx, dense });
  };
}

export function betweenTrees(repo: Repository, a: Oid, b: Oid, d: DiffOptions, cx: ShowContext): DiffPair[] {
  return d.follow ? new FileFollower(repo, d, cx).compare(a, b) : diffTrees(repo, a, b, d);
}

function show(pairs: DiffPair[], d: DiffOptions, cx: ShowContext): void {
  const left = diffcore(pairs, d, cx);
  showDiff(left, d, cx);
  // Formats that say nothing do not change the answer here.
  if (!d.byContents) d.found.changes = left.length > 0;
}

export function finish(d: DiffOptions): number {
  warnRenameLimit(d);
  return diffStatus(d);
}

/** Whether files that differ from two versions are shown against both, and if so whether without the dull parts. */
function combines(q: RevisionQuery): { dense: boolean } | null {
  const { mergeDiff } = q.log;
  return mergeDiff === "combined" || mergeDiff === "dense" ? { dense: mergeDiff === "dense" } : null;
}

const STAGES: Record<string, number> = { "--base": 1, "--ours": 2, "--theirs": 3 };

export function diffFiles(c: Invocation): number {
  const { ctx, repo } = c;
  const d = new DiffOptions(repo);
  let stage: number | undefined;
  const q = parseAll(c, d, FILES_USAGE, (x) => {
    // A number is that of a stage.
    const n = /^-(\d+)$/.exec(x) ?? /^(?:-n|--max-count=)(\d+)$/.exec(x);
    if (n) stage = Number(n[1]);
    else if (Object.hasOwn(STAGES, x)) stage = STAGES[x];
    else return x === "-q";
    return true;
  });
  const { maxCount, since, until } = q.settings;
  if (maxCount >= 0) stage = maxCount;
  if (q.items.length || (stage ?? 0) > 3 || since !== null || until !== null) throw usage(ctx, FILES_USAGE);
  d.recursive = true;
  repo.enterWorkTree();
  const cx = prepareDiff(repo, d, q.pathArgs);
  const how = combines(q) ?? (stage === undefined && d.has("patch") ? { dense: true } : null);
  show(compareFiles(repo, repo.readIndex(), cx.wt!, d, { stage, combine: how ? combiner(d, cx, how.dense) : undefined }), d, cx);
  return finish(d);
}

export function diffIndex(c: Invocation): number {
  const { ctx, repo } = c;
  const d = new DiffOptions(repo);
  let cached = false;
  let matchMissing = false;
  let mergeBase = false;
  const q = parseAll(c, d, INDEX_USAGE, (x) => {
    if (x === "--cached") cached = true;
    else if (x === "-m") matchMissing = true;
    else if (x === "--merge-base") mergeBase = true;
    else return false;
    return true;
  });
  const [one] = q.items;
  const { maxCount, since, until } = q.settings;
  if (!one || q.items.length !== 1 || maxCount >= 0 || since !== null || until !== null) throw usage(ctx, INDEX_USAGE);
  d.recursive = true;
  if (!cached) repo.enterWorkTree();
  const cx = prepareDiff(repo, d, q.pathArgs);
  const tree = mergeBase ? repo.node(baseWithHead(c, one)).tree : repo.peelTo(one.oid, "tree");
  if (tree === null) {
    ctx.error(`bad tree object ${one.name}`);
    return 128;
  }
  const how = combines(q);
  show(diffTreeIndex(repo, tree, repo.readIndex(), cx.wt ?? null, d, { cached, matchMissing, combine: how ? combiner(d, cx, how.dense) : undefined }), d, cx);
  return finish(d);
}

/** The merge base --merge-base asks for: of one commit and HEAD, or of two commits. */
export function baseWithHead(c: Invocation, one: { oid: Oid }, two?: { oid: Oid }): Oid {
  const { repo } = c;
  const commit = (r: { oid: Oid }): Oid => {
    const oid = repo.peelTo(r.oid, "commit");
    if (oid !== null) return oid;
    c.ctx.error(`object ${r.oid} is a ${repo.odb.typeOf(r.oid)}, not a commit`);
    throw fatal("no merge base found");
  };
  const a = commit(one);
  const b = two ? commit(two) : repo.head();
  if (b === null) throw fatal("unable to get HEAD");
  const bases = mergeBases(repo, a, b);
  if (bases.length === 0) throw fatal("no merge base found");
  if (bases.length > 1) throw fatal("multiple merge bases found");
  return bases[0]!;
}

export function diffTree(c: Invocation): number {
  const { ctx, repo } = c;
  repo.usesIndex = true;
  const d = new DiffOptions(repo);
  let stdin = false;
  let mergeBase = false;
  const q = parseAll(c, d, TREE_USAGE, (x) => {
    if (x === "--stdin") stdin = true;
    else if (x === "--merge-base") mergeBase = true;
    else return false;
    return true;
  });
  const { log } = q;
  const merges = log.mergeDiff ?? "off";
  if (log.combinedAllPaths && !combines(q)) throw fatal("the option '--combined-all-paths' requires '-c' or '--cc'");
  if (d.abbrev === null) log.abbrev = null;
  const pretty = log.format ?? (log.verbose ? parsePretty(repo, "medium") : null);
  log.graph = false;
  const cx = prepareDiff(repo, d, q.pathArgs);
  const { out } = cx;
  const end = d.nul ? "\0" : "\n";
  const follow = d.follow ? new FileFollower(repo, d, cx) : null;
  const shown = { merges, root: log.root, always: log.always, allPaths: log.combinedAllPaths };
  const notes = log.usesNotes(false) ? log.notes.open(repo) : null;
  const printer =
    pretty && !log.noCommitId
      ? new LogPrinter(repo, {
          out, options: log, format: pretty, date: log.date ?? undefined, color: d.useColor(out), mailmap: false,
          decorations: new Decorations(repo, () => decorationFilter(repo), false), decorate: false, source: false, parents: q.parents,
          children: false, notes, email: { subjectPrefix: "" }, highlight: null, diff: { options: d, context: cx, follow, ...shown }, nul: d.nul, linePrefix: d.linePrefix,
        })
      : null;
  const showCommit = (oid: Oid, parents: readonly Oid[]): void => {
    if (printer) {
      printer.show({ ...repo.node(oid), parents, shown: parents, unread: false, mark: "", boundary: false, hidden: false, left: false, twin: false });
      return;
    }
    const header = (_: Oid | null, needed = false): boolean => {
      if (log.noCommitId && !needed) return false;
      out.write(d.linePrefix + [oid, ...(q.parents ? parents : [])].join(" ") + end);
      return true;
    };
    showCommitDiff(repo, oid, parents, d, cx, { ...shown, ...(follow ? { compare: (from, to) => follow.compare(from, to) } : {}), header });
  };
  const compare = (x: Oid, y: Oid): void => show(betweenTrees(repo, treeOf(c, x), treeOf(c, y), d, cx), d, cx);

  const revs = q.items;
  if (mergeBase) {
    if (stdin) throw fatal("options '--stdin' and '--merge-base' cannot be used together");
    if (revs.length !== 2) throw fatal("--merge-base only works with two commits");
    const base = baseWithHead(c, revs[0]!, revs[1]);
    compare(base, revs[1]!.oid);
  } else if (revs.length === 0) {
    if (!stdin) throw usage(ctx, TREE_USAGE);
  } else if (revs.length === 1) {
    const [r] = revs;
    const oid = asCommit(c, r!.oid);
    if (oid) showCommit(oid, repo.node(oid).parents);
  } else if (revs.length === 2) {
    const [x, y] = revs[1]!.exclude ? [revs[1]!, revs[0]!] : [revs[0]!, revs[1]!];
    compare(x.oid, y.oid);
  }

  if (stdin) {
    const isTree = (id: Oid): boolean => repo.odb.typeOf(id) === "tree";
    for (let line = ctx.stdin.readLine(); line !== null; line = ctx.stdin.readLine()) {
      const { hexsz } = repo.algo;
      const ids = new RegExp(`^[0-9a-f]{${hexsz}}(?=[ \\n]|$)`).exec(line)?.[0];
      const type = ids === undefined ? null : repo.odb.typeOf(ids);
      if (ids === undefined || type === null) {
        if (ids === undefined) out.write(line + "\n");
        out.flush();
        continue;
      }
      if (type === "commit") {
        const parents = line.slice(hexsz).split(" ").filter((p) => p.length === hexsz);
        showCommit(ids, parents.length ? parents : repo.node(ids).parents);
      } else if (type === "tree") {
        const other = line.slice(hexsz + 1);
        if (other.length !== hexsz || !isTree(other)) ctx.error("Need exactly two trees, separated by a space");
        else {
          out.write(`${ids} ${other}\n`);
          compare(ids, other);
        }
      } else ctx.error(`Object ${ids} is a ${type}, not a commit or tree`);
      out.flush();
    }
  }
  return finish(d);
}

function asCommit(c: Invocation, oid: Oid): Oid | null {
  const type = c.repo.odb.typeOf(oid);
  const found = type === "commit" || type === "tag" ? c.repo.peelTo(oid, "commit") : null;
  if (found === null) c.ctx.error(`object ${oid} is a ${type}, not a commit`);
  return found;
}

function treeOf(c: Invocation, oid: Oid): Oid {
  const t = c.repo.peelTo(oid, "tree");
  if (t === null) throw fatal(`unable to read tree (${oid})`);
  return t;
}

function misuse(c: Invocation, message: BStr): ExitError {
  c.ctx.err(`usage: ${message}\n`);
  return new ExitError(129);
}

/** One record of `--raw -z`; `field` reads what follows it. */
function parsePair(algo: HashAlgo, record: BStr, field: (what: string) => BStr): DiffPair {
  if (record[0] !== ":") throw fatal("invalid raw diff input");
  let rest = record.slice(1);
  const take = (what: string, form: RegExp): BStr => {
    const m = form.exec(rest);
    if (!m) throw fatal(`unable to parse ${what}: ${rest}`);
    rest = rest.slice(m[0].length);
    return m[1]!;
  };
  const modes = [0, 0].map(() => parseInt(take("mode", /^([0-7]+) /), 8));
  if (modes.includes(S_IFDIR)) throw fatal("tree objects not supported");
  const [a, b] = [0, 0].map(() => take("object id", algo.hexsz === 40 ? /^([0-9a-f]{40}) /i : /^([0-9a-f]{64}) /i).toLowerCase()) as [Oid, Oid];
  const status = rest[0]! as DiffStatus;
  rest = rest.slice(1);
  if (!"MTADRC".includes(status)) throw fatal(`unknown diff status: ${status}`);
  const two = status === "R" || status === "C";
  const score = two ? Number(take("rename/copy score", /^(\d+)$/)) : 0;
  const path = field("path");
  const to = two ? field("destination path") : path;
  return {
    one: status === "A" || !modes[0] ? side(path, 0, algo.nullOid) : side(path, modes[0], a),
    two: status === "D" || !modes[1] ? side(to, 0, algo.nullOid) : side(to, modes[1], b),
    status,
    // As it is kept: a small number that wraps around.
    score: Math.floor((score * 60000) / 100) & 0xffff,
  };
}

/** Show pairs in the format of `--raw -z`, read from standard input. An empty record ends a batch. */
export function diffPairs(c: Invocation): number {
  const { ctx, repo } = c;
  const d = new DiffOptions(repo);
  d.loadBasicConfig(repo.config);
  const p = new Options(ctx, ["git diff-pairs -z [<diff-options>]"]);
  addDiffOptions(p, d);
  const q = new RevisionQuery(repo);
  q.parse(p.parse(c.args, { keepDashDash: true }));
  if (!d.nul) throw misuse(c, "working without -z is not supported");
  if (q.pathArgs.length) throw misuse(c, "pathspec arguments not supported");
  if (q.items.length) throw misuse(c, "revision arguments not allowed");
  if (d.formats.size === 0) d.formats.add("patch");
  d.asGiven = true;
  d.abbrev = null;
  const cx = prepareDiff(repo, d, []);
  let batch: DiffPair[] = [];
  const show = (): void => {
    runDiff(batch, d, cx);
    batch = [];
  };
  const field = (what: string): BStr => {
    const f = ctx.stdin.readRecord(0);
    if (f === null) throw fatal(`got EOF while reading ${what}`);
    return f;
  };
  let changes = false;
  for (let rec = ctx.stdin.readRecord(0); rec !== null; rec = ctx.stdin.readRecord(0)) {
    if (rec === "") {
      show();
      changes ||= d.found.changes;
      cx.out.write("\0");
      cx.out.flush();
      continue;
    }
    const pair = parsePair(repo.algo, rec, field);
    // Renames and copies keep their direction.
    batch.push(d.reverse && pair.status !== "R" && pair.status !== "C" ? { ...pair, one: pair.two, two: pair.one } : pair);
  }
  show();
  d.found.changes ||= changes;
  return finish(d);
}
