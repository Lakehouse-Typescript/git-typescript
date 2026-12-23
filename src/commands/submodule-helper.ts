import type { Invocation } from "../cli/command.js";
import { Options, USAGE } from "../cli/options.js";
import { createBranchBelow } from "../refs/branch-submodules.js";
import { branchPoint, type CreateBranchOptions } from "../refs/branch.js";
import { trackOption } from "../refs/options.js";
import { isTrackable } from "../refs/tracking.js";
import type { Repository } from "../repository.js";
import { parseFilter } from "../revision/filter.js";
import { revisions } from "../revision/parse.js";
import { absorbGitDir } from "../submodule/absorb.js";
import { addSubmodule, type AddOptions } from "../submodule/add.js";
import { cloneDefaults, cloneSubmodule, type CloneOptions } from "../submodule/clone.js";
import { deinitSubmodule } from "../submodule/deinit.js";
import { editGitmodules, mappedName } from "../submodule/edit.js";
import { checkGitDir, migrateGitDirs, shownGitDir } from "../submodule/gitdir.js";
import { initSubmodule, submoduleRemote, syncSubmodule } from "../submodule/init.js";
import { gitlinks, Names } from "../submodule/links.js";
import { checkPush } from "../submodule/push.js";
import { openSubmoduleStore } from "../submodule/repo.js";
import { gitInside } from "../submodule/run.js";
import { submoduleSummary } from "../submodule/summary.js";
import { toInit, updateSubmodules, type UpdateOptions } from "../submodule/update.js";
import { forSubmodule, submoduleStatus } from "../submodule/walk.js";
import type { BStr } from "../util/bytes.js";
import { ExitError, fatal } from "../util/errors.js";
import { Pathspec } from "../worktree/pathspec.js";

type Run = (c: Invocation, args: BStr[]) => number | void | Promise<number | void>;

const RECURSIVE = "recurse into nested submodules";
const REF_FORMAT = "specify the reference storage format to use";
const OBJECT_FORMAT = "specify the object storage format to use";

/** What the submodule command and other git commands call. */
export async function submoduleHelper(c: Invocation): Promise<number> {
  const p = new Options(c.ctx, ["git submodule--helper <command>"]);
  let run: Run | null = null;
  for (const [name, f] of Object.entries(SUBCOMMANDS)) p.sub(name, () => (run = f));
  const rest = p.parse(c.args);
  return (await run!(c, rest)) ?? 0;
}

const SUBCOMMANDS: Record<string, Run> = {
  clone,
  add,
  update,
  foreach,
  init,
  status,
  sync,
  deinit,
  summary,
  "push-check": pushCheck,
  absorbgitdirs,
  "create-branch": createBranch,
  "set-url": setUrl,
  "set-branch": setBranch,
  gitdir,
  "get-default-remote": getDefaultRemote,
  "migrate-gitdir-configs": migrate,
};

/** Options that clone, add and update have in common. */
function refFormats(p: Options, o: CloneOptions): void {
  const refs = (v: BStr | null): void => {
    if (v !== null && v !== "files" && v !== "reftable") throw fatal(`unknown ref storage format '${v}'`);
    o.refFormat = v;
  };
  p.str("ref-storage-format", "format", REF_FORMAT, refs);
  p.str("ref-format", "format", REF_FORMAT, refs, { hidden: true });
  p.str("object-storage-format", "format", OBJECT_FORMAT, (v) => {
    if (v !== null && v !== "files") throw fatal(`unknown object storage format '${v}'`);
    o.objectFormat = v;
  });
}
function references(p: Options, arg: string, o: CloneOptions): void {
  p.str("reference", arg, "reference repository", (v) => (v === null ? (o.references = []) : o.references.push(v)));
}
function depth(p: Options, help: string, o: CloneOptions): void {
  p.int("depth", "n", help, (v) => (o.depth = v));
}
function filter(p: Options, o: CloneOptions): void {
  p.str("filter", "args", "object filtering", (v) => {
    if (v !== null) parseFilter(v);
    o.filter = v;
  });
}

/** Where messages say submodules are; set when a superproject called us. */
class Place {
  prefix: BStr | null = null;
  constructor(private readonly p: Options) {}
  option(): void {
    this.p.str("super-prefix", "path", "path prefixed to the path of each submodule", (v) => (this.prefix = v), { hidden: true });
  }
  names(repo: Repository): Names {
    return new Names(repo, this.prefix);
  }
}

async function clone(c: Invocation, args: BStr[]): Promise<void> {
  const o = cloneDefaults();
  let path: BStr | null = null;
  let name: BStr | null = null;
  let url: BStr | null = null;
  const p = new Options(c.ctx, [
    "git submodule--helper clone [--prefix=<path>] [--quiet] [--reference <repository>] [--name <name>] [--depth <depth>] [--single-branch] [--filter <filter-spec>] --url <url> --path <path>",
  ]);
  p.str("prefix", "path", "alternative anchor for relative paths", () => {});
  p.str("path", "path", "where the new submodule will be cloned to", (v) => (path = v));
  p.str("name", "string", "name of the new submodule", (v) => (name = v));
  p.str("url", "string", "url where to clone the submodule from", (v) => (url = v));
  references(p, "repo", o);
  refFormats(p, o);
  p.bool("dissociate", "use --reference only while cloning", (v) => (o.dissociate = v));
  depth(p, "depth for shallow clones", o);
  p.bool("q,quiet", "suppress output for cloning a submodule", (v) => (o.quiet = v));
  p.bool("progress", "force cloning progress", (v) => (o.progress = v));
  p.bool("require-init", "disallow cloning into non-empty directory", (v) => (o.requireInit = v));
  p.bool("single-branch", "clone only one branch, HEAD or --branch", (v) => (o.singleBranch = v));
  filter(p, o);
  const rest = p.parse(args);
  if (rest.length || url === null || path === null || path === "") throw p.usageError();
  await cloneSubmodule(c.repo, name ?? path, path, url, o);
}

async function add(c: Invocation, args: BStr[]): Promise<void> {
  const o: AddOptions = { ...cloneDefaults(), branch: null, force: false, name: null };
  const p = new Options(c.ctx, ["git submodule add [<options>] [--] <repository> [<path>]"]);
  p.str("b,branch", "branch", "branch of repository to add as submodule", (v) => (o.branch = v));
  p.bool("f,force", "allow adding an otherwise ignored submodule path", (v) => (o.force = v));
  p.bool("q,quiet", "print only error messages", (v) => (o.quiet = v));
  p.bool("progress", "force cloning progress", (v) => (o.progress = v));
  references(p, "repository", o);
  refFormats(p, o);
  p.bool("dissociate", "borrow the objects from reference repositories", (v) => (o.dissociate = v));
  p.str("name", "name", "sets the submodule's name to the given string instead of defaulting to its path", (v) => (o.name = v));
  depth(p, "depth for shallow clones", o);
  const [url, path, ...more] = p.parse(args);
  if (url === undefined || more.length) throw p.usageError();
  await addSubmodule(c.repo, url, path ?? null, o);
}

async function update(c: Invocation, args: BStr[]): Promise<number> {
  const o: UpdateOptions = {
    ...cloneDefaults(), force: false, init: false, remote: false, recursive: false, noFetch: false, strategy: null, recommendShallow: null, jobs: null,
  };
  const p = new Options(c.ctx, [
    "git submodule [--quiet] update [--init [--filter=<filter-spec>]] [--remote] [-N|--no-fetch] [-f|--force] [--checkout|--merge|--rebase] [--[no-]recommend-shallow] [--reference <repository>] [--recursive] [--[no-]single-branch] [--] [<path>...]",
  ]);
  const place = new Place(p);
  const strategy = (s: "checkout" | "merge" | "rebase") => (v: boolean): void => void (o.strategy = v ? s : null);
  p.bool("f,force", "force checkout updates", (v) => (o.force = v));
  p.bool("i,init", "initialize uninitialized submodules before update", (v) => (o.init = v));
  p.bool("remote", "use SHA-1 of submodule's remote tracking branch", (v) => (o.remote = v));
  p.bool("recursive", "traverse submodules recursively", (v) => (o.recursive = v));
  p.bool("N,no-fetch", "don't fetch new objects from the remote site", (v) => (o.noFetch = v));
  place.option();
  p.bool("checkout", "use the 'checkout' update strategy (default)", strategy("checkout"));
  p.bool("m,merge", "use the 'merge' update strategy", strategy("merge"));
  p.bool("r,rebase", "use the 'rebase' update strategy", strategy("rebase"));
  references(p, "repo", o);
  refFormats(p, o);
  p.bool("dissociate", "use --reference only while cloning", (v) => (o.dissociate = v));
  depth(p, "create a shallow clone truncated to the specified number of revisions", o);
  p.int("j,jobs", "n", "parallel jobs", (v) => (o.jobs = v));
  p.bool("recommend-shallow", "whether the initial clone should follow the shallow recommendation", (v) => (o.recommendShallow = v));
  p.bool("q,quiet", "don't print cloning progress", (v) => (o.quiet = v));
  p.bool("progress", "force cloning progress", (v) => (o.progress = v));
  p.bool("require-init", "disallow cloning into non-empty directory, implies --init", (v) => (o.requireInit = v));
  p.bool("single-branch", "clone only one branch, HEAD or --branch", (v) => (o.singleBranch = v));
  filter(p, o);
  const rest = p.parse(args);
  if (o.requireInit) o.init = true;
  if (o.filter !== null && !o.init) throw p.usageError();
  if (o.jobs !== null && o.jobs < 0) throw fatal("'--jobs' cannot be negative");
  return updateSubmodules(c.repo, rest, place.names(c.repo), o);
}

async function foreach(c: Invocation, args: BStr[]): Promise<void> {
  const o = { quiet: false, recursive: false };
  const p = new Options(c.ctx, ["git submodule foreach [--quiet] [--recursive] [--] <command>"]);
  const place = new Place(p);
  place.option();
  p.bool("q,quiet", "suppress output of entering each submodule command", (v) => (o.quiet = v));
  p.bool("recursive", RECURSIVE, (v) => (o.recursive = v));
  const command = p.parse(args, { stopAtNonOption: true });
  const names = place.names(c.repo);
  for (const l of gitlinks(c.repo, [])) await forSubmodule(c.repo, l, names, command, o);
}

function init(c: Invocation, args: BStr[]): void {
  let quiet = false;
  const p = new Options(c.ctx, ["git submodule init [<options>] [<path>]"]);
  p.bool("q,quiet", "suppress output for initializing a submodule", (v) => (quiet = v));
  const rest = p.parse(args);
  const names = new Names(c.repo, null);
  for (const l of toInit(c.repo, gitlinks(c.repo, rest), rest.length > 0)) initSubmodule(c.repo, l.path, names, quiet);
}

async function status(c: Invocation, args: BStr[]): Promise<void> {
  const o = { quiet: false, cached: false, recursive: false };
  const p = new Options(c.ctx, ["git submodule status [--quiet] [--cached] [--recursive] [<path>...]"]);
  const place = new Place(p);
  place.option();
  p.bool("q,quiet", "suppress submodule status output", (v) => (o.quiet = v));
  p.bool("cached", "use commit stored in the index instead of the one stored in the submodule HEAD", (v) => (o.cached = v));
  p.bool("recursive", RECURSIVE, (v) => (o.recursive = v));
  const rest = p.parse(args);
  const names = place.names(c.repo);
  for (const l of gitlinks(c.repo, rest)) await submoduleStatus(c.repo, l, names, o);
}

async function sync(c: Invocation, args: BStr[]): Promise<void> {
  const { repo } = c;
  let quiet = false;
  let recursive = false;
  const p = new Options(c.ctx, ["git submodule sync [--quiet] [--recursive] [<path>]"]);
  const place = new Place(p);
  place.option();
  p.bool("q,quiet", "suppress output of synchronizing submodule url", (v) => (quiet = v));
  p.bool("recursive", RECURSIVE, (v) => (recursive = v));
  const rest = p.parse(args);
  const names = place.names(repo);
  for (const l of gitlinks(repo, rest)) {
    if (!syncSubmodule(repo, l, names, quiet) || !recursive) continue;
    const r = await gitInside(repo, l.path, ["submodule--helper", "sync", "--recursive", ...(quiet ? ["--quiet"] : []), names.nested(l.path)], { stdout: "inherit" });
    if (r.status !== 0) throw fatal(`failed to recurse into submodule '${l.path}'`);
  }
}

async function deinit(c: Invocation, args: BStr[]): Promise<void> {
  const o = { quiet: false, force: false };
  let all = false;
  const p = new Options(c.ctx, ["git submodule deinit [--quiet] [-f | --force] [--all | [--] [<path>...]]"]);
  p.bool("q,quiet", "suppress submodule status output", (v) => (o.quiet = v));
  p.bool("f,force", "remove submodule working trees even if they contain local changes", (v) => (o.force = v));
  p.bool("all", "unregister all submodules", (v) => (all = v));
  const rest = p.parse(args);
  if (all && rest.length) throw p.usageError("pathspec and --all are incompatible");
  if (!all && !rest.length) throw fatal("Use '--all' if you really want to deinitialize all submodules");
  const names = new Names(c.repo, null);
  for (const l of gitlinks(c.repo, rest)) await deinitSubmodule(c.repo, l, names, o);
}

function summary(c: Invocation, args: BStr[]): void {
  const { repo } = c;
  let cached = false;
  let files = false;
  let honorIgnore = false;
  let limit = -1;
  const p = new Options(c.ctx, ["git submodule summary [<options>] [<commit>] [--] [<path>]"]);
  p.bool("cached", "use the commit stored in the index instead of the submodule HEAD", (v) => (cached = v));
  p.bool("files", "compare the commit in the index with that in the submodule HEAD", (v) => (files = v));
  p.bool("for-status", "skip submodules with 'ignore_config' value set to 'all'", (v) => (honorIgnore = v));
  p.int("n,summary-limit", "n", "limit the summary size", (v) => (limit = v));
  const rest = p.parse(args);
  if (cached && files) throw fatal("options '--cached' and '--files' cannot be used together");
  const named = rest[0] === undefined || rest[0] === "" ? null : (revisions(repo).find(rest[0])?.oid ?? null);
  if (named !== null) rest.shift();
  if (rest[0] === "--") rest.shift();
  const commit = named ?? repo.head();
  if (commit !== null && !files && repo.odb.typeOf(commit) === "blob") {
    c.ctx.error(`bad tree object ${commit}`);
    throw new ExitError(128);
  }
  c.ctx.out(
    submoduleSummary(repo, { what: cached ? "cached" : files ? "files" : "all", commit, limit, honorIgnore, pathspec: Pathspec.parse(repo, rest, { preferFull: true }) }),
  );
}

function pushCheck(c: Invocation, args: BStr[]): void {
  const [head, remote, ...refspecs] = args;
  if (head === undefined || remote === undefined) throw fatal("submodule--helper push-check requires at least 2 arguments");
  checkPush(c.repo, head, remote, refspecs);
}

function absorbgitdirs(c: Invocation, args: BStr[]): void {
  const p = new Options(c.ctx, ["git submodule absorbgitdirs [<options>] [<path>...]"]);
  const place = new Place(p);
  place.option();
  const rest = p.parse(args);
  for (const l of gitlinks(c.repo, rest)) absorbGitDir(c.repo, l.path, place.prefix ?? "");
}

/** Make a branch here and in the submodules; `branch --recurse-submodules` seen from inside one of them. */
function createBranch(c: Invocation, args: BStr[]): void {
  const { ctx } = c;
  const o: CreateBranchOptions = {};
  let dryRun = false;
  const p = new Options(ctx, ["git submodule--helper create-branch [-f|--force] [--create-reflog] [-q|--quiet] [-t|--track] [-n|--dry-run] <name> <start-oid> <start-name>"]);
  p.bool("q,quiet", "print only error messages", (v) => (o.quiet = v));
  p.bool("f,force", "force creation", (v) => (o.force = v));
  p.bool("create-reflog", "create the branch's reflog", (v) => (o.createReflog = v));
  trackOption(p, (t) => (o.track = t));
  p.bool("n,dry-run", "show whether the branch would be created", (v) => (dryRun = v));
  const [name, start, follow, ...more] = p.parse(args);
  if (name === undefined || start === undefined || follow === undefined || more.length) throw p.usageError();
  if (!dryRun && !o.quiet) ctx.out(`creating branch '${name}'\n`);
  const { commit } = branchPoint(c.repo, start);
  const m = revisions(c.repo).findRef(follow);
  createBranchBelow(c.repo, name, commit, start, m !== null && isTrackable(c.repo, m.ref) ? m.ref : null, o, dryRun);
}

function setUrl(c: Invocation, args: BStr[]): void {
  const { repo } = c;
  let quiet = false;
  const p = new Options(c.ctx, ["git submodule set-url [--quiet] <path> <newurl>"]);
  p.bool("q,quiet", "suppress output for setting url of a submodule", (v) => (quiet = v));
  const [path, url, ...more] = p.parse(args);
  if (path === undefined || url === undefined || more.length) throw p.usageError();
  editGitmodules(repo, mappedName(repo, path), "url", url);
  syncSubmodule(repo, { path }, new Names(repo, null), quiet);
}

function setBranch(c: Invocation, args: BStr[]): number {
  const { repo } = c;
  let branch: BStr | null = null;
  let unset = false;
  const p = new Options(c.ctx, ["git submodule set-branch [-q|--quiet] (-d|--default) <path>", "git submodule set-branch [-q|--quiet] (-b|--branch) <branch> <path>"]);
  p.bool("q,quiet", "suppress output for setting default tracking branch of a submodule", () => {}, { hidden: true });
  p.bool("d,default", "set the default tracking branch to master", (v) => (unset = v));
  p.str("b,branch", "branch", "set the default tracking branch", (v) => (branch = v));
  const [path, ...more] = p.parse(args);
  if (branch === null && !unset) throw fatal("--branch or --default required");
  if (branch !== null && unset) throw fatal("options '--branch' and '--default' cannot be used together");
  if (path === undefined || more.length) throw p.usageError();
  return editGitmodules(repo, mappedName(repo, path), "branch", branch) ? 0 : 1;
}

function gitdir(c: Invocation, args: BStr[]): number {
  if (args.length !== 1) {
    c.ctx.err("usage: git submodule--helper gitdir <name>\n");
    return USAGE;
  }
  checkGitDir(c.repo, args[0]!);
  c.ctx.out(`${shownGitDir(c.repo, args[0]!)}\n`);
  return 0;
}

function getDefaultRemote(c: Invocation, args: BStr[]): void {
  const { repo } = c;
  const p = new Options(c.ctx, ["git submodule--helper get-default-remote <path>"]);
  const [given, ...more] = p.parse(args);
  if (given === undefined || more.length) throw p.usageError();
  const path = repo.toRepoPath(given);
  const sub = openSubmoduleStore(repo, path);
  if (!sub) throw fatal(`could not get a repository handle for submodule '${path}'`);
  c.ctx.out(`${submoduleRemote(repo, path, sub)}\n`);
}

function migrate(c: Invocation): void {
  migrateGitDirs(c.repo);
}
