import { runGit, type NestedOptions } from "../cli/nested.js";
import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { exists } from "../util/fsutil.js";
import type { CloneOptions } from "./clone.js";
import { connect } from "./connect.js";
import { submoduleGitDir } from "./gitdir.js";
import { initSubmodule, submoduleRemote, superprojectUrl } from "./init.js";
import { gitlinks, Names, type Gitlink } from "./links.js";
import { forgetSubmodules, isActiveSubmodule, parseUpdateStrategy, submodules, type Submodule, type UpdateStrategy } from "./modules.js";
import { forgetOpened, openSubmodule, refuseSymlinks, submoduleEnv } from "./repo.js";
import { gitInside } from "./run.js";

export interface UpdateOptions extends CloneOptions {
  force: boolean;
  init: boolean;
  remote: boolean;
  recursive: boolean;
  noFetch: boolean;
  /** Given on the command line. */
  strategy: "checkout" | "merge" | "rebase" | null;
  recommendShallow: boolean | null;
  jobs: number | null;
}

interface Target {
  link: Gitlink;
  sub: Submodule;
  /** There was nothing in the work tree before. */
  fresh: boolean;
}

/** Bring submodules to the commits the superproject records, getting their repositories first where needed. Returns the exit status. */
export async function updateSubmodules(repo: Repository, args: readonly BStr[], names: Names, o: UpdateOptions): Promise<number> {
  const links = gitlinks(repo, args);
  if (o.init) for (const l of toInit(repo, links, args.length > 0)) initSubmodule(repo, l.path, names, o.quiet);
  const targets = await obtain(repo, links, args.length > 0, names, o);
  if (targets === null) return 1;
  let status = 0;
  for (const t of targets) {
    const shown = names.show(t.link.path);
    const strategy = strategyFor(repo, t.sub, o);
    if (typeof strategy === "string") throw fatal(`Invalid update mode '${strategy}' configured for submodule path '${shown}'`, "CONFIG_INVALID");
    const r = await new OneUpdate(repo, t, strategy, shown, o).run();
    if (r === 0) continue;
    if (r > 1) return r;
    status = r;
  }
  return status;
}

/** Without paths, `submodule.active` limits what gets initialized. */
export function toInit(repo: Repository, links: Gitlink[], given: boolean): Gitlink[] {
  return !given && repo.config.has("submodule.active") ? links.filter((l) => isActiveSubmodule(repo, l.path)) : links;
}

/** The way to update a submodule; the text of a setting that makes no sense. */
function strategyFor(repo: Repository, s: Submodule, o: UpdateOptions): UpdateStrategy | BStr {
  if (o.strategy) return { type: o.strategy };
  const own = repo.config.get(`submodule.${s.name}.update`);
  return own === null ? (s.update ?? { type: "checkout" }) : (parseUpdateStrategy(own) ?? own);
}

/** First step: clone what is missing. Everything is tried twice; null when something stays missing. */
async function obtain(repo: Repository, links: Gitlink[], warn: boolean, names: Names, o: UpdateOptions): Promise<Target[] | null> {
  const { ctx } = repo;
  const list = submodules(repo);
  const jobs = o.jobs ?? repo.config.int("submodule.fetchjobs") ?? list.fetchJobs ?? 1;
  ctx.trace.log("", `run_processes_parallel: preparing to run up to ${jobs || ctx.platform.cpus()} tasks`);
  const targets: Target[] = [];
  const again: { path: BStr; args: BStr[] }[] = [];
  for (const link of links) {
    const shown = names.show(link.path);
    if (link.unmerged) {
      ctx.err(`Skipping unmerged submodule ${shown}\n`);
      continue;
    }
    const sub = list.byPath(link.path);
    const strategy = sub && strategyFor(repo, sub, o);
    if (strategy && typeof strategy !== "string" && strategy.type === "none") {
      ctx.err(`Skipping submodule '${shown}'\n`);
      continue;
    }
    if (!sub || !isActiveSubmodule(repo, link.path, sub.name)) {
      if (warn) ctx.err(`Submodule path '${shown}' not initialized\nMaybe you want to use 'update --init'?\n`);
      continue;
    }
    const fresh = !exists(ctx.fs, `${repo.requireWorkTree()}/${link.path}/.git`);
    targets.push({ link, sub, fresh });
    if (!fresh) continue;
    const clone = cloneArguments(repo, sub, link.path, o);
    if (await runClone(repo, clone)) continue;
    ctx.err(`Failed to clone '${link.path}'. Retry scheduled\n`);
    again.push({ path: link.path, args: clone });
  }
  for (const { path, args } of again) {
    if (await runClone(repo, args)) continue;
    ctx.err(`Failed to clone '${path}' a second time, aborting\n`);
    ctx.trace.log("", "run_processes_parallel: done");
    return null;
  }
  ctx.trace.log("", "run_processes_parallel: done");
  return targets;
}

function cloneArguments(repo: Repository, s: Submodule, path: BStr, o: UpdateOptions): BStr[] {
  const own = repo.config.get(`submodule.${s.name}.url`);
  if (own === null && s.url === null) throw fatal(`cannot clone submodule '${s.name}' without a URL`);
  const url = own ?? superprojectUrl(repo, s.url!, { quiet: true });
  const args: BStr[] = ["submodule--helper", "clone"];
  if (o.progress) args.push("--progress");
  if (o.quiet) args.push("--quiet");
  const depth = o.recommendShallow !== false && s.shallow ? 1 : o.depth;
  if (depth) args.push(`--depth=${depth}`);
  if (o.filter !== null) args.push(`--filter=${o.filter}`);
  if (o.requireInit) args.push("--require-init");
  if (o.refFormat !== null) args.push(`--ref-storage-format=${o.refFormat}`);
  if (o.objectFormat !== null) args.push(`--object-storage-format=${o.objectFormat}`);
  args.push("--path", path, "--name", s.name, "--url", url);
  for (const r of o.references) args.push("--reference", r);
  if (o.dissociate) args.push("--dissociate");
  if (o.singleBranch !== null) args.push(o.singleBranch ? "--single-branch" : "--no-single-branch");
  return args;
}
async function runClone(repo: Repository, args: BStr[]): Promise<boolean> {
  return (await runGit(repo.ctx, args, { cwd: repo.requireWorkTree(), stdout: "inherit" })).status === 0;
}

class OneUpdate {
  private readonly path: BStr;
  constructor(
    private readonly repo: Repository,
    private readonly t: Target,
    private readonly strategy: UpdateStrategy,
    private readonly shown: BStr,
    private readonly o: UpdateOptions,
  ) {
    this.path = t.link.path;
  }

  /** 0, or 1 when others may go on, or the status to stop with. */
  async run(): Promise<number> {
    const { repo, t, o } = this;
    refuseSymlinks(repo, this.path);
    this.reconnect();
    const sub = this.open();
    const head = t.fresh ? null : sub.head();
    if (!t.fresh && head === null) throw fatal(`Unable to find current revision in submodule path '${this.shown}'`);
    let want = t.link.oid;
    if (o.remote) want = await this.remoteTip(sub);
    if (want !== head || o.force) {
      const status = await this.move(want);
      if (status !== 0) return status;
    }
    if (!o.recursive) return 0;
    forgetSubmodules(repo);
    const r = await this.git(this.nestedArguments(), { stdout: "inherit" });
    if (r.status !== 0) repo.ctx.err(`fatal: Failed to recurse into submodule path '${this.shown}'\n`);
    return r.status;
  }

  private open(): Repository {
    const sub = openSubmodule(this.repo, this.path);
    if (!sub) throw fatal(`could not get a repository handle for submodule '${this.shown}'`);
    return sub;
  }
  private git(args: readonly BStr[], o: NestedOptions = {}): ReturnType<typeof runGit> {
    return gitInside(this.repo, this.path, args, o);
  }

  /** The link between a fresh work tree and its git directory, in case the submodule moved. */
  private reconnect(): void {
    const { repo, t } = this;
    if (!t.fresh) return;
    const place = `${repo.requireWorkTree()}/${this.path}`;
    if (exists(repo.ctx.fs, `${place}/.git`)) return;
    connect(repo, place, submoduleGitDir(repo, t.sub.name));
  }

  /** With --remote: the commit the followed branch is at upstream. */
  private async remoteTip(sub: Repository): Promise<Oid> {
    const { repo, t, o } = this;
    const remote = submoduleRemote(repo, this.path, sub);
    let branch = repo.config.get(`submodule.${t.sub.name}.branch`) ?? t.sub.branch ?? "HEAD";
    if (branch === ".") {
      const ref = repo.headRef();
      if (ref === null) throw fatal(`Submodule (${this.path}) branch configured to inherit branch from superproject, but the superproject is not on any branch`);
      branch = ref.replace(/^refs\/heads\//, "");
    }
    if (!o.noFetch && (await this.fetch(false)) !== 0) throw fatal(`Unable to fetch in submodule path '${this.path}'`);
    forgetOpened(repo);
    const ref = `refs/remotes/${remote}/${branch}`;
    const tip = this.open().refs.resolve(ref)?.oid ?? null;
    if (tip === null) throw fatal(`Unable to find ${ref} revision in submodule path '${this.path}'`);
    return tip;
  }

  private async fetch(quiet: boolean, oid: Oid | null = null): Promise<number> {
    const { o } = this;
    const args: BStr[] = ["fetch"];
    if (quiet) args.push("--quiet");
    if (o.depth) args.push(`--depth=${o.depth}`);
    if (oid !== null) args.push(submoduleRemote(this.repo, this.path, this.open()), oid);
    return (await this.git(args, { stdout: "inherit" })).status;
  }

  /** Whether a commit is there and reachable from some ref. */
  private async reachable(oid: Oid): Promise<boolean> {
    const r = await this.git(["rev-list", "-n", "1", oid, "--not", "--all"], { stderr: "ignore" });
    return r.status === 0 && r.stdout === "";
  }

  private async obtainCommit(oid: Oid): Promise<void> {
    if (await this.reachable(oid)) return;
    const { ctx } = this.repo;
    const { quiet } = this.o;
    if ((await this.fetch(quiet)) !== 0) ctx.err(`Unable to fetch in submodule path '${this.shown}'; trying to directly fetch ${oid}:\n`);
    if (await this.reachable(oid)) return;
    if ((await this.fetch(quiet, oid)) !== 0) throw fatal(`Fetched in submodule path '${this.shown}', but it did not contain ${oid}. Direct fetching of that commit failed.`);
  }

  private async move(oid: Oid): Promise<number> {
    const { t, o, shown } = this;
    const { ctx } = this.repo;
    if (!o.noFetch) await this.obtainCommit(oid);
    // Merging or rebasing something that has just been cloned makes no sense.
    const how: UpdateStrategy = t.fresh && this.strategy.type !== "command" ? { type: "checkout" } : this.strategy;
    const quiet = o.quiet ? ["--quiet"] : [];
    let status: number;
    let failure: BStr;
    let done: BStr;
    if (how.type === "command") {
      const cmd = `${how.command} ${oid}`;
      status = (await ctx.runOpen([cmd], { shell: true, cwd: `${this.repo.requireWorkTree()}/${this.path}`, env: submoduleEnv(ctx.env), stdout: "inherit", stdin: "inherit" })).status;
      failure = `Execution of '${cmd}' failed in submodule path '${shown}'`;
      done = `'${cmd}'`;
    } else {
      const args = how.type === "merge" ? ["merge", ...quiet, oid] : how.type === "rebase" ? ["rebase", ...quiet, oid] : ["checkout", "-q", ...(t.fresh || o.force ? ["-f"] : []), oid];
      status = (await this.git(args, { stdout: "inherit" })).status;
      failure = `Unable to ${how.type === "none" ? "checkout" : how.type} '${oid}' in submodule path '${shown}'`;
      done = `${{ merge: "merged in", rebase: "rebased into", checkout: "checked out", none: "" }[how.type]} '${oid}'`;
    }
    if (status !== 0) {
      ctx.err(`fatal: ${failure}\n`);
      return how.type === "checkout" ? status : 128;
    }
    if (!o.quiet) ctx.out(`Submodule path '${shown}': ${done}\n`);
    return 0;
  }

  private nestedArguments(): BStr[] {
    const { o } = this;
    const args: BStr[] = ["submodule--helper", "update", "--recursive", `--super-prefix=${this.shown}/`, `--jobs=${o.jobs ?? 1}`];
    const on = (v: boolean | null, name: string, off = false): void => {
      if (v) args.push(`--${name}`);
      else if (off && v === false) args.push(`--no-${name}`);
    };
    on(o.quiet, "quiet");
    on(o.force, "force");
    on(o.init, "init");
    on(o.remote, "remote");
    on(o.noFetch, "no-fetch");
    on(o.dissociate, "dissociate");
    on(o.progress, "progress");
    on(o.requireInit, "require-init");
    if (o.depth) args.push(`--depth=${o.depth}`);
    if (o.strategy) args.push(`--${o.strategy}`);
    for (const r of o.references) args.push("--reference", r);
    if (o.refFormat !== null) args.push(`--ref-storage-format=${o.refFormat}`);
    if (o.objectFormat !== null) args.push(`--object-storage-format=${o.objectFormat}`);
    if (o.filter !== null) args.push(`--filter=${o.filter}`);
    on(o.recommendShallow, "recommend-shallow", true);
    on(o.singleBranch, "single-branch", true);
    return args;
  }
}
