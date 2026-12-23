import { runGit, type NestedOptions } from "../cli/nested.js";
import type { Oid } from "../objects/hash.js";
import { countStaleRecords } from "../merge/rerere.js";
import { joinCount } from "../packs/geometry.js";
import { ReflogExpirer } from "../refs/expire.js";
import type { Repository } from "../repository.js";
import { remotesOf } from "../transport/remote.js";
import type { BStr } from "../util/bytes.js";
import { parseExpiry } from "../util/date.js";
import { readDirOrEmpty } from "../util/fsutil.js";
import { pruneVerdict } from "../worktree/linked.js";
import { packRefsAndLogs, repackAll } from "./gc.js";
import { excess, freePacks, manyLoose, type GcSettings } from "./settings.js";

/** One run of `git maintenance` as its tasks see it. */
export class Upkeep {
  constructor(
    readonly repo: Repository,
    readonly settings: GcSettings,
    /** Only what is worth it by now. */
    readonly auto: boolean,
    readonly quiet: boolean,
  ) {}

  /** Runs a command. False when it fails, after saying `complaint`. */
  async git(args: readonly BStr[], complaint?: string, o: NestedOptions = { stdout: "inherit" }): Promise<boolean> {
    const { ctx } = this.repo;
    const { status } = await runGit(ctx, args, o);
    if (status !== 0 && complaint) ctx.error(complaint);
    return status === 0;
  }
  get progress(): BStr {
    return this.quiet ? "--no-progress" : "--progress";
  }
  get quietly(): BStr[] {
    return this.quiet ? ["--quiet"] : [];
  }
}

type Step = (u: Upkeep) => Promise<boolean>;

export interface Task {
  readonly name: BStr;
  /** The part that has to be over before other commands start. */
  readonly foreground?: Step;
  readonly background?: Step;
  /** With --auto: whether there is something to do. */
  needed(u: Upkeep): boolean;
}

/** `maintenance.<task>.auto` says how much has to come together: 0 stands for never, less for always. */
function atLeast(name: BStr, usual: number, enough: (u: Upkeep, n: number) => boolean): (u: Upkeep) => boolean {
  return (u) => {
    const n = u.repo.config.int(`maintenance.${name}.auto`, usual);
    return n !== 0 && (n < 0 || enough(u, n));
  };
}

const prefetch: Task = {
  name: "prefetch",
  // It is about being ahead of the user, not about cleaning up after them.
  needed: () => false,
  async background(u) {
    let ok = true;
    for (const r of remotesOf(u.repo).all()) {
      if (r.skipFetchAll) continue;
      ok = (await u.git(["fetch", r.name, "--prefetch", "--prune", "--no-tags", "--no-write-fetch-head", "--recurse-submodules=no", ...u.quietly])) && ok;
    }
    if (!ok) u.repo.ctx.error("failed to prefetch remotes");
    return ok;
  },
};

function* looseIds(repo: Repository): Generator<Oid> {
  const rest = new RegExp(`^[0-9a-f]{${repo.algo.hexsz - 2}}$`);
  for (let i = 0; i < 256; i++) {
    const two = i.toString(16).padStart(2, "0");
    for (const { name } of readDirOrEmpty(repo.ctx.fs, `${repo.odb.dir}/${two}`)) if (rest.test(name)) yield two + name;
  }
}

function take<T>(from: Iterable<T>, most: number): T[] {
  const out: T[] = [];
  for (const x of from) {
    out.push(x);
    if (out.length >= most) break;
  }
  return out;
}

const looseObjects: Task = {
  name: "loose-objects",
  needed: atLeast("loose-objects", 100, ({ repo }, n) => take(looseIds(repo), n).length >= n),
  async background(u) {
    const { repo } = u;
    if (!(await u.git(["prune-packed", ...u.quietly]))) return false;
    const batch = repo.config.int("maintenance.loose-objects.batchSize", 50000);
    const ids = take(looseIds(repo), batch === 0 ? Infinity : Math.max(batch, 1));
    if (ids.length === 0) return true;
    const args = ["pack-objects", u.quiet ? "--quiet" : "--no-quiet", `${repo.show(repo.objectDir)}/pack/loose`];
    return u.git(args, undefined, { stdin: ids.map((id) => id + "\n").join(""), stdout: "ignore" });
  },
};

const incrementalRepack: Task = {
  name: "incremental-repack",
  needed(u) {
    return u.repo.config.bool("core.multipackindex", true) && enoughPacks(u);
  },
  async background(u) {
    const { repo } = u;
    if (!repo.config.bool("core.multipackindex", true)) {
      repo.ctx.warning("skipping incremental-repack task because core.multiPackIndex is disabled");
      return true;
    }
    const midx = (args: BStr[], complaint: string): Promise<boolean> => u.git(["multi-pack-index", ...args], complaint);
    if (!(await midx(["write", u.progress], "failed to write multi-pack-index"))) return false;
    if (!(await midx(["expire", u.progress], "'git multi-pack-index expire' failed"))) return false;
    return midx(["repack", u.progress, `--batch-size=${batchSize(repo)}`], "'git multi-pack-index repack' failed");
  },
};
const enoughPacks = atLeast("incremental-repack", 10, ({ repo }, n) => repo.odb.packs().filter((p) => p.local && !p.covered).length >= n);

/** Large enough for all packs but the largest one, up to two gigabytes. */
function batchSize(repo: Repository): number {
  repo.odb.reset();
  const sizes = repo.odb.packs().filter((p) => p.local).map((p) => repo.ctx.fs.stat(p.packPath)?.size ?? 0).sort((a, b) => b - a);
  return Math.min((sizes[1] ?? 0) + 1, 0x7fffffff);
}

const splitFactor = ({ config }: Repository): number => config.int("maintenance.geometric-repack.splitFactor", 2);

/** The packs of a geometric progression, and how many of the smallest are to become one. */
function progression(repo: Repository): { packs: number; join: number } {
  const packs = freePacks(repo).filter((p) => !p.has("mtimes") && !p.has("promisor"));
  const sizes = packs.map((p) => ({ count: p.count, path: repo.show(p.packPath) })).sort((a, b) => a.count - b.count);
  return { packs: packs.length, join: joinCount(sizes, splitFactor(repo)) };
}

const geometricRepack: Task = {
  name: "geometric-repack",
  needed: atLeast("geometric-repack", 6700, ({ repo }, n) => progression(repo).join > 0 || manyLoose(repo, n)),
  async background(u) {
    const { repo, settings } = u;
    if (repo.precious) return true;
    const { packs, join } = progression(repo);
    const args = ["repack", "-d", "-l", ...(u.quiet ? ["-q"] : [])];
    // When all of them are to be joined, what is unreachable can be dealt with as well.
    if (packs === join) args.push(...repackAll(settings, { cruft: settings.cruft, prune: settings.prune, maxCruftSize: settings.maxCruftSize, expireTo: null }));
    else args.push(`--geometric=${splitFactor(repo)}`);
    return u.git([...args, "--write-midx"], "failed to run (null)");
  },
};

const gc: Task = {
  name: "gc",
  needed: ({ repo }) => excess(repo) !== null,
  foreground: (u) => packRefsAndLogs(u.repo, u.settings, u.auto),
  background: (u) => u.git(["gc", ...(u.auto ? ["--auto"] : []), u.quiet ? "--quiet" : "--no-quiet", "--no-detach", "--skip-foreground-tasks"]),
};

/** Whether at least `most` commits that refs lead to are not in the commit-graph. */
function uncovered(repo: Repository, most: number): boolean {
  const graph = repo.commitGraph;
  const seen = new Set<Oid>();
  const queue: Oid[] = [];
  const add = (oid: Oid | null): void => {
    if (oid === null || seen.has(oid) || (graph && graph.find(oid) >= 0)) return;
    seen.add(oid);
    queue.push(oid);
  };
  for (const r of repo.refs.list("refs/")) if (r.oid !== null) add(repo.peelTo(r.oid, "commit"));
  for (let oid = queue.pop(); oid !== undefined && seen.size < most; oid = queue.pop()) for (const p of repo.tryNode(oid)?.parents ?? []) add(p);
  return seen.size >= most;
}

const commitGraph: Task = {
  name: "commit-graph",
  needed: atLeast("commit-graph", 100, ({ repo }, n) => uncovered(repo, n)),
  async background(u) {
    if (!u.repo.config.bool("core.commitgraph", true)) return true;
    return u.git(["commit-graph", "write", "--split", "--reachable", u.progress], "failed to write commit-graph");
  },
};

const packRefs: Task = {
  name: "pack-refs",
  needed: ({ repo }) => repo.refs.needsPacking({ auto: true }),
  foreground: (u) => u.git(["pack-refs", "--all", "--prune"]),
};

const reflogExpire: Task = {
  name: "reflog-expire",
  needed: atLeast("reflog-expire", 100, ({ repo }, n) => new ReflogExpirer(repo, {}).countOld("HEAD", n) >= n),
  foreground: (u) => u.git(["reflog", "expire", "--all"]),
};

const worktreePrune: Task = {
  name: "worktree-prune",
  needed: atLeast("worktree-prune", 1, ({ repo, settings }, n) => {
    const expire = parseExpiry(settings.pruneWorktrees, repo.ctx.clock)!;
    return readDirOrEmpty(repo.ctx.fs, `${repo.commonDir}/worktrees`).filter((e) => pruneVerdict(repo, e.name, expire).prune).length >= n;
  }),
  background: (u) => u.git(["worktree", "prune", "--expire", u.settings.pruneWorktrees]),
};

const rerereGc: Task = {
  name: "rerere-gc",
  // One of 256 directories tells enough.
  needed: atLeast("rerere-gc", 512, ({ repo }, n) => countStaleRecords(repo, "17") * 256 >= n),
  background: (u) => u.git(["rerere", "gc", ...(u.auto ? ["--skip-locked"] : [])]),
};

/** All there is, in the order in which it is done. */
export const TASKS: readonly Task[] = [prefetch, looseObjects, incrementalRepack, geometricRepack, gc, commitGraph, packRefs, reflogExpire, worktreePrune, rerereGc];
