import type { Invocation } from "../cli/command.js";
import { Options, USAGE } from "../cli/options.js";
import type { Context } from "../context.js";
import { showCombinedFile } from "../diff/combined.js";
import { showCommitDiff, type CommitDiffOptions } from "../diff/commit-diff.js";
import { diffFiles as compareFiles, diffTreeIndex, diffTrees, side } from "../diff/compare.js";
import { addDiffOptions, DiffOptions } from "../diff/options.js";
import { diffStatus, showDiff, warnRenameLimit, type ShowContext } from "../diff/output.js";
import { prepareDiff, runDiff } from "../diff/run.js";
import type { DiffPair, DiffSide, DiffStatus } from "../diff/types.js";
import type { Oid } from "../objects/hash.js";
import { splitArguments, type SplitArguments } from "../revision/arguments.js";
import { mergeBases } from "../revision/graph.js";
import { formatCommit, parsePretty, type PrettyFormat } from "../revision/pretty.js";
import { revisions } from "../revision/parse.js";
import type { BStr } from "../util/bytes.js";
import { ExitError, fatal } from "../util/errors.js";
import { COMMON_DIFF_HELP } from "./diff-usage.js";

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

/** Options of the command itself, then the shared ones. */
function parseAll(c: Invocation, d: DiffOptions, text: string, own: (a: BStr) => boolean): SplitArguments {
  const { ctx, repo } = c;
  if (c.args.length === 1 && c.args[0] === "-h") {
    ctx.out(text);
    throw new ExitError(0);
  }
  d.loadBasicConfig(repo.config);
  const p = new Options(ctx, []);
  addDiffOptions(p, d);
  return splitArguments(repo, c.args, (args, i) => {
    if (own(args[i]!)) return i;
    const n = p.tryOne(args, i);
    if (n < 0) throw usage(ctx, text);
    return n;
  });
}

/** For comparisons that show some files against two versions at once. */
export function combiner(d: DiffOptions, cx: ShowContext, dense: boolean) {
  return (two: DiffSide, sides: DiffSide[]): void => showCombinedFile(two, sides, d, { ...cx, dense });
}

export function finish(d: DiffOptions): number {
  warnRenameLimit(d);
  return diffStatus(d);
}

const rawByDefault = (d: DiffOptions): void => {
  if (d.formats.size === 0) d.formats.add("raw");
};

export function diffFiles(c: Invocation): number {
  const { ctx, repo } = c;
  const d = new DiffOptions(repo);
  let stage: number | undefined;
  const how = { combined: false, dense: false };
  const STAGES: Record<string, number> = { "-0": 0, "-1": 1, "-2": 2, "-3": 3, "--base": 1, "--ours": 2, "--theirs": 3 };
  const a = parseAll(c, d, FILES_USAGE, (x) => {
    if (x in STAGES) stage = STAGES[x];
    else if (x === "-q") return true;
    else if (x === "-c" || x === "--cc") {
      how.combined = true;
      how.dense = x === "--cc";
    }
    else return false;
    return true;
  });
  if (a.revisions.length) throw usage(ctx, FILES_USAGE);
  d.recursive = true;
  if (how.combined && d.formats.size === 0) d.formats.add("patch");
  rawByDefault(d);
  const cx = prepareDiff(repo, d, a.paths);
  const { wt } = cx;
  if (!wt) throw fatal("this operation must be run in a work tree");
  if (stage === undefined && !how.combined && d.has("patch")) how.combined = how.dense = true;
  runDiff(compareFiles(repo, repo.readIndex(), wt, d, { stage, combine: how.combined ? combiner(d, cx, how.dense) : undefined }), d, cx);
  return finish(d);
}

export function diffIndex(c: Invocation): number {
  const { ctx, repo } = c;
  const d = new DiffOptions(repo);
  let cached = false;
  let matchMissing = false;
  let mergeBase = false;
  let combined = "";
  const a = parseAll(c, d, INDEX_USAGE, (x) => {
    if (x === "--cached") cached = true;
    else if (x === "-m") matchMissing = true;
    else if (x === "--merge-base") mergeBase = true;
    else if (x === "-c" || x === "--cc") combined = x;
    else return false;
    return true;
  });
  const [one] = a.revisions;
  if (!one || a.revisions.length !== 1 || one.hidden) throw usage(ctx, INDEX_USAGE);
  d.recursive = true;
  if (combined && d.formats.size === 0) d.formats.add("patch");
  rawByDefault(d);
  if (!cached) repo.requireWorkTree();
  const cx = prepareDiff(repo, d, a.paths);
  const tree = mergeBase ? repo.node(baseWithHead(c, one)).tree : repo.peelTo(one.oid, "tree");
  if (tree === null) {
    ctx.error(`bad tree object ${one.name}`);
    return 128;
  }
  runDiff(diffTreeIndex(repo, tree, repo.readIndex(), cx.wt ?? null, d, { cached, matchMissing, combine: combined ? combiner(d, cx, combined === "--cc") : undefined }), d, cx);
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
  const d = new DiffOptions(repo);
  let stdin = false;
  let mergeBase = false;
  let commitId = true;
  let pretty: PrettyFormat | null = null;
  const o: CommitDiffOptions = { merges: "off", root: false, allPaths: false, always: false, header: () => undefined };
  const a = parseAll(c, d, TREE_USAGE, (x) => {
    switch (x) {
      case "--stdin": stdin = true; break;
      case "-m": o.merges = "separate"; break;
      case "-c": o.merges = "combined"; break;
      case "--cc": o.merges = "dense"; break;
      case "-r": d.recursive = true; break;
      case "-t": d.recursive = d.showTrees = true; break;
      case "-v": pretty = parsePretty(repo, "medium"); break;
      case "--pretty": pretty = parsePretty(repo, "medium"); break;
      case "--oneline":
        pretty = parsePretty(repo, "oneline");
        d.abbrev ??= -1;
        break;
      case "--root": o.root = true; break;
      case "--always": o.always = true; break;
      case "--no-commit-id": commitId = false; break;
      case "--combined-all-paths": o.allPaths = true; break;
      case "--merge-base": mergeBase = true; break;
      default:
        if (x.startsWith("--pretty=") || x.startsWith("--format=")) pretty = parsePretty(repo, x.slice(9));
        else return false;
    }
    return true;
  });
  if (o.allPaths && o.merges !== "combined" && o.merges !== "dense") throw fatal("the option '--combined-all-paths' requires '-c' or '--cc'");
  if (o.merges === "dense" && d.formats.size === 0) d.formats.add("patch");
  rawByDefault(d);
  const cx = prepareDiff(repo, d, a.paths);
  const { out } = cx;
  const end = d.nul ? "\0" : "\n";
  const showCommit = (oid: Oid, parents: readonly Oid[]): void => {
    showCommitDiff(repo, oid, parents, d, cx, {
      ...o,
      header: (parent) => {
        if (pretty) out.write(formatCommit(repo, oid, pretty, { abbrev: d.abbrev, color: d.useColor(out) }) + (parent ? "" : ""));
        else if (commitId) out.write(`${d.abbrev === null ? oid : revisions(repo).abbrev(oid, d.abbrev < 0 ? null : d.abbrev)}${end}`);
      },
    });
  };
  const compare = (x: Oid, y: Oid): void => runDiff(diffTrees(repo, treeOf(c, x), treeOf(c, y), d), d, cx);

  const revs = a.revisions;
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
    const [x, y] = revs[1]!.hidden ? [revs[1]!, revs[0]!] : [revs[0]!, revs[1]!];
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

const PAIR = /^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) ([A-Z])(\d*)$/;

/** Show pairs in the format of `--raw -z`, read from standard input. An empty record ends a batch. */
export function diffPairs(c: Invocation): number {
  const { ctx, repo } = c;
  const d = new DiffOptions(repo);
  d.loadBasicConfig(repo.config);
  const p = new Options(ctx, ["git diff-pairs -z [<diff-options>]"]);
  addDiffOptions(p, d);
  const rest = p.parse(c.args);
  if (rest.length) throw p.usageError(`unrecognized argument: ${rest[0]}`);
  if (!d.nul) throw p.usageError("working without -z is not supported");
  if (d.pathspec) throw p.usageError("pathspec arguments not supported");
  if (d.formats.size === 0) d.formats.add("patch");
  const cx = prepareDiff(repo, d, []);
  let batch: DiffPair[] = [];
  const show = (): void => {
    showDiff(batch, d, cx);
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
    if (rec[0] !== ":") throw fatal("invalid raw diff input");
    const m = PAIR.exec(rec);
    if (!m) throw fatal(`unable to parse raw diff input: ${rec}`);
    const [, modeA, modeB, a, b, letter, score] = m as unknown as string[];
    const path = field("path");
    const two = letter === "R" || letter === "C";
    const to = two ? field("destination path") : path;
    const pair: DiffPair = {
      one: side(path, parseInt(modeA!, 8), a!),
      two: side(to, parseInt(modeB!, 8), b!),
      status: letter as DiffStatus,
      score: Math.floor((Number(score || 0) * 60000) / 100),
    };
    if (two) pair.source = { uses: letter === "R" ? 1 : 2 };
    batch.push(pair);
  }
  show();
  d.found.changes ||= changes;
  return finish(d);
}
