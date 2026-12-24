import { runGit } from "../cli/nested.js";
import { GRAPH_DEFAULTS, writeCommitGraph } from "../commit-graph/write.js";
import { runHook } from "../hooks.js";
import type { Pack } from "../objects/pack.js";
import { unlinkPack } from "../packs/midx-maintain.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { ExitError, fatal } from "../util/errors.js";
import { exists, readDirOrEmpty } from "../util/fsutil.js";
import { continueInBackground } from "./background.js";
import { claimGc, forgetLastRun, lastRunFailed, logged } from "./gc-guard.js";
import { autoLimits, excess, manyLoose, type Excess, type GcSettings } from "./settings.js";

export interface GcOptions {
  quiet: boolean;
  /** Only when there is much to do. */
  auto: boolean;
  aggressive: boolean;
  force: boolean;
  /** Null: nothing goes. */
  prune: BStr | null;
  cruft: boolean;
  maxCruftSize: number;
  keepLargest: boolean;
  expireTo: BStr | null;
  /** The caller takes care of refs and reflogs. */
  skipForeground: boolean;
  detach: boolean;
  /** We are the part that outlives a run with `detach`, and these are the arguments for it. */
  background: boolean;
  args: readonly BStr[];
}

type Repacking = Pick<GcOptions, "prune" | "cruft" | "maxCruftSize" | "expireTo"> & { keep?: readonly Pack[] };

/** Arguments for `git repack` that put everything into one pack and keep apart, unpack or drop what is unreachable. */
export function repackAll(settings: GcSettings, o: Repacking): BStr[] {
  const args: BStr[] = [];
  const dropAll = o.prune === "now";
  if (o.cruft && (!dropAll || o.expireTo !== null)) {
    args.push("--cruft");
    if (o.prune !== null) args.push(`--cruft-expiration=${o.prune}`);
    if (o.maxCruftSize) args.push(`--max-cruft-size=${o.maxCruftSize}`);
    if (o.expireTo !== null) args.push(`--expire-to=${o.expireTo}`);
  } else if (dropAll) args.push("-a");
  else {
    args.push("-A");
    if (o.prune !== null) args.push(`--unpack-unreachable=${o.prune}`);
  }
  for (const p of o.keep ?? []) args.push(`--keep-pack=${p.packPath.slice(p.packPath.lastIndexOf("/") + 1)}`);
  if (settings.filter) args.push(`--filter=${settings.filter}`);
  if (settings.filterTo) args.push(`--filter-to=${settings.filterTo}`);
  return args;
}

/** Whether the user's own check has nothing against it. */
export const mayRunUnasked = (repo: Repository): boolean => !runHook(repo, "pre-auto-gc", []);

/** One run of `git gc`. */
export class GarbageCollection {
  constructor(
    private readonly repo: Repository,
    private readonly settings: GcSettings,
    private readonly o: GcOptions,
  ) {}

  async run(): Promise<void> {
    const { repo, o } = this;
    const { ctx } = repo;
    if (o.background) return logged(repo, () => this.collect());
    if (o.auto) {
      if (!excess(repo)) return;
      if (!o.skipForeground && !mayRunUnasked(repo)) return;
      if (!o.quiet) {
        ctx.err(`Auto packing the repository ${o.detach ? "in background " : ""}for optimum performance.\n`);
        ctx.err('See "git help gc" for manual housekeeping.\n');
      }
    }
    if (!o.detach) return this.collect();
    if (lastRunFailed(repo, this.settings.logExpiry)) return;
    const release = this.claim();
    if (!release) return;
    if (!o.skipForeground && !(await packRefsAndLogs(repo, this.settings, o.auto))) throw new ExitError(128);
    release();
    if (!continueInBackground(ctx, ["gc", "--background", ...o.args])) await this.collect();
  }

  /** Null when another process is collecting and nobody needs to know. */
  private claim(): (() => void) | null {
    const { repo, o } = this;
    const r = claimGc(repo, o.force);
    if ("release" in r) return r.release;
    if (o.auto || o.detach || o.background) return null;
    throw fatal(`gc is already running on machine '${r.host}' pid ${r.pid} (use --force if not)`, "LOCKED");
  }

  private async git(args: readonly BStr[]): Promise<boolean> {
    return (await runGit(this.repo.ctx, args, { stdout: "inherit" })).status === 0;
  }

  private async must(args: readonly BStr[]): Promise<void> {
    if (!(await this.git(args))) throw fatal(`failed to run ${args[0]}`);
  }

  private async collect(): Promise<void> {
    const { repo, o, settings } = this;
    if (!this.claim()) return;
    if (!o.skipForeground && !o.background) await packRefsAndLogs(repo, settings, o.auto);
    await this.must(["worktree", "prune", "--expire", settings.pruneWorktrees]);
    await this.must(["rerere", "gc", ...(o.auto ? ["--skip-locked"] : [])]);
    const limits = autoLimits(repo);
    if (!repo.precious) await this.objects(o.auto ? excess(repo) : null);
    if (settings.writeGraph) {
      writeCommitGraph(repo, { ...GRAPH_DEFAULTS, objectDir: repo.objectDir, source: { kind: "refs" }, progress: !o.quiet && !o.background });
      repo.resetCommitGraph();
    }
    if (o.auto && manyLoose(repo, limits.loose)) repo.ctx.warning("There are too many unreachable loose objects; run 'git prune' to remove them.");
    forgetLastRun(repo);
  }

  private async objects(much: Excess | null): Promise<void> {
    const { repo, o, settings } = this;
    const args = ["repack", "-d", "-l"];
    if (o.aggressive) {
      args.push("-f");
      if (settings.aggressiveDepth > 0) args.push(`--depth=${settings.aggressiveDepth}`);
      if (settings.aggressiveWindow > 0) args.push(`--window=${settings.aggressiveWindow}`);
    }
    if (o.quiet) args.push("-q");
    // What a few loose objects need is no more than a pack of their own.
    if (much && !much.packs) args.push("--no-write-bitmap-index");
    else args.push(...repackAll(settings, { ...o, keep: this.keep() }));
    if (!(await this.git(args))) throw this.stopped();
    if (o.prune !== null) {
      const partial = repo.partial ? ["--exclude-promisor-objects"] : [];
      if (!(await this.git(["prune", "--expire", o.prune, ...(o.quiet ? ["--no-progress"] : []), ...partial]))) throw this.stopped();
    }
    repo.odb.reset();
    removeStrayIndexes(repo);
  }

  private stopped(): ExitError {
    this.repo.ctx.error("failed to run (null)");
    return new ExitError(128);
  }

  /** Packs so large that they are better left alone. */
  private keep(): Pack[] {
    const { repo, o, settings } = this;
    const size = (p: Pack): number => repo.ctx.fs.stat(p.packPath)?.size ?? 0;
    const own = repo.odb.packs().filter((p) => p.local && !p.has("mtimes"));
    const largest = own.length ? [own.reduce((a, b) => (size(b) > size(a) ? b : a))] : [];
    if (o.keepLargest && !o.auto) return largest;
    if (settings.bigPack <= 0) return [];
    const big = own.filter((p) => size(p) >= settings.bigPack);
    const { packs } = autoLimits(repo);
    return o.auto && packs > 0 && big.length >= packs ? largest : big;
  }
}

/** Tidying that has to be done while the user waits, since commands that follow could get in the way. */
export async function packRefsAndLogs(repo: Repository, settings: GcSettings, auto: boolean): Promise<boolean> {
  const { ctx } = repo;
  const steps: BStr[][] = [];
  if (settings.packRefs) steps.push(["pack-refs", "--all", "--prune", ...(auto ? ["--auto"] : [])]);
  if (settings.expireReflogs) steps.push(["reflog", "expire", "--all"]);
  for (const args of steps) {
    if ((await runGit(ctx, args, { stdout: "inherit" })).status === 0) continue;
    ctx.error(`failed to run ${args[0]}`);
    return false;
  }
  return true;
}

/** Indexes whose pack is gone, and what belongs to them. */
function removeStrayIndexes(repo: Repository): void {
  const { fs } = repo.ctx;
  const dir = `${repo.objectDir}/pack`;
  for (const { name } of readDirOrEmpty(fs, dir)) {
    if (!name.endsWith(".idx")) continue;
    const stem = `${dir}/${name.slice(0, -4)}`;
    if (!exists(fs, `${stem}.pack`)) unlinkPack(repo, stem);
  }
}
