import type { Oid } from "../objects/hash.js";
import { parseCommitLinks } from "../objects/commit.js";
import { trailer } from "../packs/index-file.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { fatal, GitError, strerror } from "../util/errors.js";
import { readOrNull } from "../util/fsutil.js";
import { Progress } from "../util/progress.js";
import { GRAPH_CHAIN, GRAPH_FILE, graphHome, graphWants, openFlatGraph, openGraphChain, readGraphChain, type CommitGraph } from "./graph.js";
import type { GraphLayer } from "./layer.js";

export interface GraphVerifyOptions {
  objectDir: BStr;
  /** Only the newest layer of a chain. */
  shallow: boolean;
  progress: boolean;
}

const WRONG = 1;
const BAD_SUM = 2;

/** Compares a commit-graph with the commits themselves. Returns the exit code; there being no graph is fine. */
export function verifyGraph(repo: Repository, o: GraphVerifyOptions): number {
  const { ctx } = repo;
  const home = graphHome(repo);
  const flat = `${o.objectDir}/${GRAPH_FILE}`;
  const wants = graphWants(repo);
  let graph: CommitGraph | null;
  if (ctx.fs.stat(flat)) {
    try {
      ctx.fs.close(ctx.fs.open(flat, "r"));
    } catch (e) {
      throw fatal(`Could not open commit-graph '${flat}': ${strerror(e)}`);
    }
    graph = openFlatGraph(home, o.objectDir, wants);
  } else {
    const names = readGraphChain(home, o.objectDir);
    if (names === null) return 0;
    if (names === "short") throw fatal(`could not open commit-graph chain '${o.objectDir}/${GRAPH_CHAIN}': Invalid argument`, "OBJECT_CORRUPT");
    const dirs = [o.objectDir, ...repo.odb.directories().filter((d) => d !== o.objectDir)];
    graph = openGraphChain(home, dirs, names, wants);
  }
  if (!graph) return WRONG;
  const layers = o.shallow ? [graph.top] : [...graph.layers].reverse();
  const bar = Progress.open(ctx, o.progress, "Verifying commits in commit graph", layers.reduce((n, l) => n + l.count, 0));
  const check = new GraphCheck(repo, graph, bar);
  // Bits of all layers together.
  let status = 0;
  for (const l of layers) status |= check.layer(l);
  bar?.stop();
  graph.close();
  if (!graph.incomplete) return status;
  ctx.error("one or more commit-graph chain files could not be loaded");
  return WRONG;
}

class GraphCheck {
  private sound = true;
  private done = 0;
  /** Commits with a level and without. */
  private numbered: Oid | null = null;
  private bare: Oid | null = null;

  constructor(
    private readonly repo: Repository,
    private readonly graph: CommitGraph,
    private readonly bar: Progress | null,
  ) {}

  private complain(message: string): void {
    this.sound = false;
    this.repo.ctx.err(message + "\n");
  }

  layer(l: GraphLayer): number {
    const { repo } = this;
    const summed = trailer(repo.ctx.platform, repo.algo, readOrNull(repo.ctx.fs, l.path)!).ok;
    if (!summed) this.complain("the commit-graph file has incorrect checksum and is likely corrupt");
    this.sound = true;
    if (this.lookup(l)) {
      this.numbered = this.bare = null;
      for (let i = 0; i < l.count; i++) {
        this.done++;
        this.bar?.update(this.done);
        this.commit(l, i);
      }
      if (this.bare && this.numbered) this.complain(`commit-graph has both zero and non-zero generations (e.g., commits '${this.bare}' and '${this.numbered}')`);
    }
    return !this.sound ? WRONG : summed ? 0 : BAD_SUM;
  }

  /** Whether the names are in order and lead to something. */
  private lookup(l: GraphLayer): boolean {
    const { graph } = this;
    let fine = true;
    const wrong = (message: string): void => {
      fine = false;
      this.complain(message);
    };
    let at = 0;
    const fan = (i: number): void => {
      if (l.fan(at) !== i) wrong(`commit-graph has incorrect fanout value: fanout[${at}] = ${l.fan(at)} != ${i}`);
      at++;
    };
    let last = "";
    for (let i = 0; i < l.count; i++) {
      const oid = l.oidAt(i);
      if (i && last >= oid) wrong(`commit-graph has incorrect OID order: ${last} then ${oid}`);
      last = oid;
      while (at < l.rawAt(i)[0]!) fan(i);
      if (!graph.nodeAt(l.below + i, oid)) wrong(`failed to parse commit ${oid} from commit-graph`);
    }
    while (at < 256) fan(l.count);
    return fine;
  }

  private commit(l: GraphLayer, i: number): void {
    const { graph } = this;
    const pos = l.below + i;
    const oid = l.oidAt(i);
    const stored = graph.nodeAt(pos, oid)!;
    const real = this.real(oid);
    if (!real) {
      this.complain(`failed to parse commit ${oid} from object database for commit-graph`);
      return;
    }
    if (stored.tree !== real.tree) this.complain(`root tree OID for commit ${oid} in commit-graph is ${stored.tree} != ${real.tree}`);
    const number = (p: number): number => (graph.dated ? graph.correctedDate(p) : graph.nodeAt(p)!.generation);
    let least = 0;
    const places = graph.parentsAt(pos)!;
    for (let k = 0; k < stored.parents.length; k++) {
      const want = real.parents[k];
      if (want === undefined) {
        this.complain(`commit-graph parent list for commit ${oid} is too long`);
        break;
      }
      const is = stored.parents[k]!;
      if (is !== want) this.complain(`commit-graph parent for ${oid} is ${is} != ${want}`);
      least = Math.max(least, number(places[k]!));
    }
    if (real.parents.length > stored.parents.length) this.complain(`commit-graph parent list for commit ${oid} terminates early`);
    const own = number(pos);
    if (own === 0) this.bare ??= oid;
    else this.numbered ??= oid;
    if (own !== 0 && own < least + 1) this.complain(`commit-graph generation for commit ${oid} is ${own} < ${least + 1}`);
    if (stored.date !== real.date) this.complain(`commit date for commit ${oid} in commit-graph is ${stored.date} != ${real.date}`);
  }

  private real(oid: Oid): { tree: Oid; parents: Oid[]; date: number } | null {
    const { repo } = this;
    try {
      const o = repo.odb.tryRead(oid);
      if (o?.type === "commit") return parseCommitLinks(o.data, repo.algo, oid);
      repo.ctx.error(`Could not read ${oid}`);
    } catch (e) {
      if (!(e instanceof GitError) || e.code === "OBJECT_CORRUPT") throw e;
      repo.ctx.error(e.message);
    }
    return null;
  }
}
