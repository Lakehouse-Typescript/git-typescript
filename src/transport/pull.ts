import { missingValue, parseBool } from "../config/config.js";
import { fetchedSources } from "../merge/heads.js";
import { requireSignature } from "../commit/signature.js";
import { hasLocalChanges } from "../merge/autostash.js";
import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { forkPoint } from "../revision/fork-point.js";
import { isAncestor, walkCommits } from "../revision/graph.js";
import { revisions } from "../revision/parse.js";
import { newGitlinks } from "../submodule/changed.js";
import { adviceOn } from "../util/advice.js";
import type { BStr } from "../util/bytes.js";
import { ExitError, fatal } from "../util/errors.js";
import { exists } from "../util/fsutil.js";
import { reportFailures, unpackTrees } from "../worktree/unpack.js";
import { WorkTree } from "../worktree/worktree.js";
import { runGit } from "../cli/nested.js";
import { parseRefspec, trackingRef } from "./refspec.js";
import { remotesOf } from "./remote.js";

export type RebaseMode = "no" | "yes" | "merges" | "interactive";

export interface PullOptions {
  verbosity: number;
  progress: boolean | null;
  /** Null: as configured. */
  rebase: RebaseMode | null;
  recurse: boolean | null;
  autostash: boolean | null;
  unrelated: boolean;
  dryRun: boolean;
  ff: "allow" | "only" | "never" | null;
  verifySignatures: boolean;
  /** An unborn branch takes even --no-verify-signatures for a wish to check. */
  wantsSignature: boolean;
  /** For the reflogs, unless the environment says something else. */
  action: BStr;
  /** Arguments for the other commands. Those for merge come around --ff. */
  fetch: BStr[];
  merge: BStr[];
  mergeLate: BStr[];
  rebaseArgs: BStr[];
}

/** Read a value of pull.rebase and its relatives; null when it makes no sense. */
export function readRebase(v: BStr | null, complain: (text: string) => void): RebaseMode | null {
  const b = parseBool(v);
  if (b !== null) return b ? "yes" : "no";
  if (v === "merges" || v === "m") return "merges";
  if (v === "interactive" || v === "i") return "interactive";
  if (v === "preserve" || v === "p") complain("'preserve' superseded by 'merges'");
  return null;
}

/** Fetch, then bring the current branch together with what came. Returns the exit status. */
export async function pull(repo: Repository, remote: BStr | null, specs: readonly BStr[], o: PullOptions): Promise<number> {
  return new Pull(repo, remote, specs, o).run();
}

class Pull {
  private rebase: RebaseMode = "no";
  /** Neither the user nor the configuration says how to bring diverging branches together. */
  private undecided = false;
  private ff: PullOptions["ff"];
  private autostash: boolean | null;
  private readonly env: Record<string, BStr | undefined>;

  constructor(
    private repo: Repository,
    private readonly remote: BStr | null,
    private readonly specs: readonly BStr[],
    private readonly o: PullOptions,
  ) {
    this.ff = o.ff;
    this.autostash = o.autostash;
    this.env = repo.ctx.env["GIT_REFLOG_ACTION"] ? {} : { GIT_REFLOG_ACTION: o.action };
  }

  async run(): Promise<number> {
    const { o } = this;
    this.decide();
    this.refuseUnfinished();
    const before = this.repo.refs.oid("HEAD");
    if (this.rebase !== "no") this.requireClean(before);
    const old = this.rebase === "no" ? null : this.forkPoint(before);
    if ((await this.git(["fetch", "--update-head-ok", ...this.volume(true), ...o.fetch, ...(this.remote === null ? [] : [this.remote]), ...this.specs])) !== 0) return 1;
    if (o.dryRun) return 0;
    this.repo = this.reopen();
    const { repo } = this;
    const { ctx } = repo;
    const now = repo.refs.oid("HEAD");
    if (before !== null && now !== null && before !== now) this.followFetch(before, now);
    const sources = fetchedSources(repo);
    const heads = sources.map((s) => s.commit);
    if (!heads.length) return this.noCandidates();
    if (before === null) return this.intoUnborn(heads);
    if (this.rebase !== "no" && heads.length > 1) throw fatal("Cannot rebase onto multiple branches.", "INVALID_ARGUMENT");
    const [theirs] = heads as [Oid];
    const canFollow = heads.length === 1 && isAncestor(repo, before, theirs);
    const diverged = !canFollow && !heads.every((h) => isAncestor(repo, h, before));
    if (this.ff === "only") {
      if (heads.length > 1) throw fatal("Cannot fast-forward to multiple branches.", "INVALID_ARGUMENT");
      if (diverged) {
        if (adviceOn(ctx, repo.config, "diverging")) ctx.hint(CANNOT_FOLLOW);
        throw fatal("Not possible to fast-forward, aborting.", "MERGE_FAILED");
      }
      this.rebase = "no";
    }
    if (this.undecided && diverged) {
      ctx.hint(UNDECIDED);
      throw fatal("Need to specify how to reconcile divergent branches.", "MERGE_FAILED");
    }
    let status: number;
    if (this.rebase === "no") status = await this.merge();
    else {
      const onto = sources[0]!.named;
      const base = old !== null && !isAncestor(repo, old, theirs) ? old : onto;
      if (this.recurses && this.touchesSubmodules(before, base)) throw fatal("cannot rebase with locally recorded submodule modifications", "MERGE_FAILED");
      if (canFollow) {
        this.ff = "only";
        status = await this.merge();
      } else status = await this.rebaseOnto(onto, base);
    }
    if (status === 0 && this.recurses) return this.git(["submodule", "update", "--recursive", this.rebase === "no" ? "--checkout" : "--rebase", ...this.volume(false)], true);
    return status;
  }

  private get recurses(): boolean {
    return this.o.recurse ?? this.repo.config.bool("submodule.recurse", false);
  }

  /** What to do, from the command line and the configuration. */
  private decide(): void {
    const { repo, o } = this;
    const { config } = repo;
    if (this.ff === null) this.ff = configuredFf(repo);
    if (o.rebase !== null) this.rebase = o.rebase;
    else {
      const branch = remotesOf(repo).currentBranch()?.name;
      const key = [branch === undefined ? null : `branch.${branch}.rebase`, "pull.rebase"].find((k) => k !== null && config.has(k));
      if (key) {
        const v = config.entry(key)!.value;
        const mode = readRebase(v, (text) => repo.ctx.error(`${v}: ${text}`));
        if (mode === null) throw fatal(`invalid value for '${key}': '${v}'`, "CONFIG_INVALID");
        this.rebase = mode;
      } else this.undecided = this.ff === null;
    }
    // What is asked for now counts more than a setting.
    if (o.rebase !== null && o.ff === null && this.ff === "only") this.ff = "allow";
    this.autostash ??= config.bool("pull.autostash") ?? (this.rebase === "no" ? null : config.bool("rebase.autostash", false));
    if (config.has("submodule.recurse")) config.bool("submodule.recurse");
  }

  private refuseUnfinished(): void {
    const { repo } = this;
    const { ctx, config } = repo;
    const advice = (text: string): void => {
      if (adviceOn(ctx, config, "resolveConflict")) ctx.hint(text);
    };
    if (repo.readIndex().unmerged()) {
      ctx.error("Pulling is not possible because you have unmerged files.");
      advice("Fix them up in the work tree, and then use 'git add/rm <file>'\nas appropriate to mark resolution and make a commit.");
      throw fatal("Exiting because of an unresolved conflict.", "IN_PROGRESS");
    }
    if (exists(ctx.fs, repo.gitPath("MERGE_HEAD"))) {
      ctx.error("You have not concluded your merge (MERGE_HEAD exists).");
      advice("Please, commit your changes before merging.");
      throw fatal("Exiting because of unfinished merge.", "IN_PROGRESS");
    }
  }

  private requireClean(head: Oid | null): void {
    const { repo } = this;
    const { ctx } = repo;
    if (head === null) {
      if (exists(ctx.fs, repo.indexPath)) throw fatal("Updating an unborn branch with changes added to the index.", "WOULD_OVERWRITE");
      return;
    }
    if (this.autostash) return;
    const ix = repo.readIndex();
    const wt = new WorkTree(repo, () => ix);
    wt.refresh(ix);
    const { staged, unstaged } = hasLocalChanges(repo, ix, wt);
    if (ix.changed || ix.cacheChanged) ix.tryWrite();
    if (!staged && !unstaged) return;
    if (unstaged) ctx.error("cannot pull with rebase: You have unstaged changes.");
    if (staged) ctx.error(unstaged ? "additionally, your index contains uncommitted changes." : "cannot pull with rebase: Your index contains uncommitted changes.");
    ctx.error("Please commit or stash them.", "WOULD_OVERWRITE");
    throw new ExitError(128);
  }

  /** Where our branch left the one it is about to go on top of, before that was rewritten. */
  private forkPoint(head: Oid | null): Oid | null {
    const { repo, specs } = this;
    if (head === null || specs.length > 1) return null;
    const all = remotesOf(repo);
    const branch = all.currentBranch();
    const remote = this.remote ?? all.defaultName(branch).name;
    let ref: BStr | null = null;
    if (specs.length) {
      const spec = parseRefspec(specs[0]!, "fetch");
      if (spec.pattern || spec.negative) return null;
      if (spec.src === "" || spec.src === "HEAD") ref = `refs/remotes/${remote}/HEAD`;
      else {
        const src = spec.src.startsWith("refs/") ? spec.src : `refs/heads/${spec.src.replace(/^heads\//, "")}`;
        if (!src.startsWith("refs/heads/")) return null;
        ref = remote === "." ? src : trackingRef(all.known(remote)?.fetchSpecs ?? [], src);
      }
    } else if (branch && (this.remote === null || this.remote === branch.remote)) ref = revisions(repo).tryUpstream(branch.name);
    const full = ref === null ? null : repo.refs.resolve(ref);
    return full?.oid ? forkPoint(repo, full.name, head) : null;
  }

  // ---- running the other commands

  private volume(progress: boolean): BStr[] {
    const { verbosity: n, progress: p } = this.o;
    const out: BStr[] = Array.from({ length: Math.abs(n) }, () => (n < 0 ? "-q" : "-v"));
    if (progress && p !== null) out.push(p ? "--progress" : "--no-progress");
    return out;
  }

  private async git(args: BStr[], fromTop = false): Promise<number> {
    const { ctx, workTree } = this.repo;
    ctx.stdout.flush();
    const r = await runGit(ctx, args, { env: this.env, stdin: "inherit", stdout: "inherit", stderr: "inherit", ...(fromTop && workTree !== null ? { cwd: workTree } : {}) });
    return r.status;
  }

  /** The repository as the fetch has left it. */
  private reopen(): Repository {
    const { repo } = this;
    repo.odb.refresh();
    repo.resetGrafts();
    repo.reloadConfig();
    return repo;
  }

  private merge(): Promise<number> {
    const { o, ff } = this;
    const args = ["merge", ...this.volume(true), ...o.merge];
    if (ff !== null) args.push(ff === "only" ? "--ff-only" : ff === "allow" ? "--ff" : "--no-ff");
    args.push(...o.mergeLate, ...this.stash());
    if (o.unrelated) args.push("--allow-unrelated-histories");
    return this.git([...args, "FETCH_HEAD"]);
  }

  private rebaseOnto(theirs: Oid, base: Oid): Promise<number> {
    const { o, repo } = this;
    if (o.verifySignatures) repo.ctx.warning("ignoring --verify-signatures for rebase");
    const mode = this.rebase === "merges" ? ["--rebase-merges"] : this.rebase === "interactive" ? ["--interactive"] : [];
    return this.git(["rebase", ...this.volume(false), ...mode, ...o.rebaseArgs, ...this.stash(), "--onto", theirs, base]);
  }

  private stash(): BStr[] {
    return this.autostash === null ? [] : [this.autostash ? "--autostash" : "--no-autostash"];
  }

  private touchesSubmodules(head: Oid, base: Oid): boolean {
    const { repo } = this;
    for (const c of walkCommits(repo, { include: [head], exclude: [base] })) {
      if (!c.parents.length) continue;
      if (!newGitlinks(repo, c.tree, c.parents.map((p) => repo.node(p).tree)).next().done) return true;
    }
    return false;
  }

  // ---- special cases

  /** The fetch has moved the current branch: bring the files along. */
  private followFetch(before: Oid, now: Oid): void {
    const { repo } = this;
    repo.ctx.warning(`fetch updated the current branch head.\nfast-forwarding your working tree from\ncommit ${before}.`);
    if (this.moveFiles(repo.node(before).tree, now)) return;
    throw fatal(
      `Cannot fast-forward your working tree.\nAfter making sure that you saved anything precious from\n$ git diff ${before}\noutput, run\n$ git reset --hard\nto recover.`,
      "WOULD_OVERWRITE",
    );
  }

  private intoUnborn(heads: readonly Oid[]): number {
    const { repo } = this;
    if (heads.length > 1) throw fatal("Cannot merge multiple branches into empty head.", "INVALID_ARGUMENT");
    if (this.o.wantsSignature) requireSignature(repo, heads[0]!, this.o.verbosity);
    if (!this.moveFiles(repo.algo.emptyTree, heads[0]!)) return 1;
    repo.refs.update("HEAD", heads[0]!, repo.refs.oid("HEAD"), { message: "initial pull" });
    return 0;
  }

  private moveFiles(from: Oid, to: Oid): boolean {
    const { repo } = this;
    const lock = repo.lockIndex();
    try {
      const ix = repo.readIndex();
      const wt = new WorkTree(repo, () => ix);
      wt.refresh(ix);
      const r = unpackTrees(repo, ix, wt, { trees: [from, repo.node(to).tree], merge: true, update: true, command: "merge", origin: { treeish: to } });
      if (!r.ok) {
        reportFailures(repo, r.failures, "merge");
        return false;
      }
      ix.clearUndo();
      ix.writeTo(lock);
      return true;
    } finally {
      lock.rollback();
    }
  }

  /** Say why there is nothing to go on with. */
  private noCandidates(): number {
    const { repo, remote, specs } = this;
    const { ctx } = repo;
    const branch = remotesOf(repo).currentBranch();
    const rebasing = this.rebase !== "no";
    if (specs.length) {
      ctx.err(rebasing ? "There is no candidate for rebasing against among the refs that you just fetched.\n" : "There are no candidates for merging among the refs that you just fetched.\n");
      ctx.err("Generally this means that you provided a wildcard refspec which had no\nmatches on the remote end.\n");
    } else if (remote !== null && branch && branch.remote !== remote) {
      ctx.because("NO_UPSTREAM");
      ctx.err(`You asked to pull from the remote '${remote}', but did not specify\na branch. Because this is not the default configured remote\nfor your current branch, you must specify a branch on the command line.\n`);
    } else if (!branch || !branch.merge.length || branch.remote === null) {
      ctx.because("NO_UPSTREAM");
      ctx.err(branch ? "There is no tracking information for the current branch.\n" : "You are not currently on a branch.\n");
      ctx.err(rebasing ? "Please specify which branch you want to rebase against.\n" : "Please specify which branch you want to merge with.\n");
      ctx.err("See git-pull(1) for details.\n\n    git pull <remote> <branch>\n\n");
      if (branch) {
        const all = remotesOf(repo).all();
        const from = all.length === 1 ? all[0]!.name : "<remote>";
        ctx.err(`If you wish to set tracking information for this branch you can do so with:\n\n    git branch --set-upstream-to=${from}/<branch> ${branch.name}\n\n`);
      }
    } else ctx.err(`Your configuration specifies to merge with the ref '${branch.merge[0]!}'\nfrom the remote, but no such ref was fetched.\n`);
    return 1;
  }
}

function configuredFf(repo: Repository): PullOptions["ff"] {
  const e = repo.config.entry("pull.ff");
  if (!e) return null;
  const b = parseBool(e.value);
  if (b !== null) return b ? "allow" : "never";
  if (e.value === null) throw missingValue(e);
  if (e.value !== "only") throw fatal(`invalid value for 'pull.ff': '${e.value}'`, "CONFIG_INVALID");
  return "only";
}

const CANNOT_FOLLOW = `Diverging branches can't be fast-forwarded, you need to either:

	git merge --no-ff

or:

	git rebase

Disable this message with "git config set --global advice.diverging false"`;

const UNDECIDED = `You have divergent branches and need to specify how to reconcile them.
You can do so by running one of the following commands sometime before
your next pull:

  git config pull.rebase false  # merge
  git config pull.rebase true   # rebase
  git config pull.ff only       # fast-forward only

You can replace "git config" with "git config --global" to set a default
preference for all repositories. You can also pass --rebase, --no-rebase,
or --ff-only on the command line to override the configured default per
invocation.`;
