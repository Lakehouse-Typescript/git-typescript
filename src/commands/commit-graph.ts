import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import { bloomChoice, graphUsable } from "../commit-graph/graph.js";
import { verifyGraph } from "../commit-graph/verify.js";
import { GRAPH_DEFAULTS, GraphWriter, type GraphSource, type SplitMode } from "../commit-graph/write.js";
import type { Repository } from "../repository.js";
import { matchObjectDir } from "../objects/place.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { parseExpiry } from "../util/date.js";

const VERIFY = "git commit-graph verify [--object-dir <dir>] [--shallow] [--[no-]progress]";
const WRITE = `git commit-graph write [--object-dir <dir>] [--append]
                       [--split[=<strategy>]] [--reachable | --stdin-packs | --stdin-commits]
                       [--changed-paths] [--[no-]max-new-filters <n>] [--[no-]progress]
                       <split-options>`;

export function commitGraph(c: Invocation): number {
  const { ctx } = c;
  let run: ((repo: () => Repository, args: BStr[]) => number) | null = null;
  const o = new Options(ctx, [VERIFY, WRITE]);
  o.sub("verify", () => (run = verify)).sub("write", () => (run = write));
  const rest = o.parse(c.args);
  if (!run) throw o.usageError("need a subcommand");
  return (run as typeof verify)(() => c.repo, rest);
}

function common(o: Options, s: { progress: boolean; objectDir: BStr | null }): void {
  o.bool("progress", "force progress reporting", (v) => (s.progress = v));
  o.str("object-dir", "dir", "the object directory to store the graph", (v) => (s.objectDir = v));
}

function placeOf(repo: Repository, given: BStr | null): BStr {
  const hit = given === null ? repo.objectDir : matchObjectDir(repo, given);
  if (hit === null) throw fatal(`could not find object directory matching ${given}`, "NOT_FOUND");
  return hit;
}

function verify(repoOf: () => Repository, args: BStr[]): number {
  const repo = repoOf();
  const s = { progress: repo.ctx.stderr.isTTY, objectDir: null as BStr | null };
  let shallow = false;
  const o = new Options(repo.ctx, [VERIFY]);
  o.bool("shallow", "if the commit-graph is split, only verify the tip file", (v) => (shallow = v));
  common(o, s);
  if (o.parse(args).length) throw o.usageError();
  repo.odb.replacements = null;
  return verifyGraph(repo, { objectDir: placeOf(repo, s.objectDir), shallow, progress: s.progress });
}

const SPLITS: Record<string, SplitMode> = { "no-merge": "no-merge", replace: "replace" };

function write(repoOf: () => Repository, args: BStr[]): number {
  const repo = repoOf();
  const { ctx, config } = repo;
  const s = { progress: ctx.stderr.isTTY, objectDir: null as BStr | null };
  const w = { ...GRAPH_DEFAULTS, maxNewFilters: config.int("commitgraph.maxnewfilters", -1) };
  const from = { refs: false, packs: false, commits: false };
  const o = new Options(ctx, [WRITE]);
  o.bool("reachable", "start walk at all refs", (v) => (from.refs = v));
  o.bool("stdin-packs", "scan pack-indexes listed by stdin for commits", (v) => (from.packs = v));
  o.bool("stdin-commits", "start walk at commits listed by stdin", (v) => (from.commits = v));
  o.bool("append", "include all commits already in the commit-graph file", (v) => (w.append = v));
  o.bool("changed-paths", "enable computation for changed paths", (v) => (w.changedPaths = v));
  o.opt("split", "...", "allow writing an incremental commit-graph file", (v) => {
    const mode = v === null ? "merge" : SPLITS[v];
    if (!mode) throw fatal(`unrecognized --split argument, ${v}`, "INVALID_ARGUMENT");
    w.split = mode;
  }, { noNeg: true, hint: "..." });
  o.int("max-commits", "n", "maximum number of commits in a non-base split commit-graph", (v) => (w.maxCommits = v));
  o.int("size-multiple", "n", "maximum ratio between two levels of a split commit-graph", (v) => (w.sizeMultiple = v || GRAPH_DEFAULTS.sizeMultiple));
  o.str("expire-time", "expiry-date", "only expire files older than a given date-time", (v) => {
    const t = v === null ? null : parseExpiry(v, ctx.clock);
    if (v !== null && t === null) throw fatal(`malformed expiration date '${v}'`, "INVALID_ARGUMENT");
    w.expire = t || null;
  });
  o.str("max-new-filters", "...", "maximum number of changed-path Bloom filters to compute", (v) => {
    if (v !== null && !/^([-+]?\d+)?$/.test(v)) throw o.fail("option `max-new-filters' expects a numerical value");
    w.maxNewFilters = v === null ? -1 : Number(v);
  }, { hint: "..." });
  common(o, s);
  if (o.parse(args).length) throw o.usageError();
  if (Object.values(from).filter(Boolean).length > 1) throw fatal("use at most one of --reachable, --stdin-commits, or --stdin-packs", "INVALID_ARGUMENT");
  const objectDir = placeOf(repo, s.objectDir);
  if (!config.bool("core.commitgraph", true)) {
    ctx.warning("attempting to write a commit-graph, but 'core.commitGraph' is disabled");
    return 0;
  }
  const { version } = bloomChoice(repo);
  if (version < -1 || version > 2) {
    ctx.warning(`attempting to write a commit-graph, but 'commitGraph.changedPathsVersion' (${version}) is not supported`);
    return 0;
  }
  // The file is about the commits themselves.
  repo.odb.replacements = null;
  if (!graphUsable(repo)) return 0;
  const source: GraphSource = from.refs ? { kind: "refs" } : from.packs ? { kind: "packs", list: [...ctx.stdin.records()] } : from.commits ? { kind: "commits", list: [...ctx.stdin.records()] } : { kind: "packed" };
  return new GraphWriter(repo, { ...w, objectDir, source, progress: s.progress }, repo.commitGraph).run() ? 0 : 1;
}
