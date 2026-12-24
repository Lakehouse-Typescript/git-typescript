import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import type { Merge3Options } from "../merge/merge3.js";
import { badBranchName, branchName, newBranchName } from "../refs/branch.js";
import type { Track } from "../refs/tracking.js";
import type { Repository } from "../repository.js";
import { looksLikePath, refuseBoth } from "../revision/arguments.js";
import { RecurseOption } from "../submodule/recurse-option.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { originOf } from "../worktree/origin.js";
import { PathspecFile } from "../worktree/arguments.js";
import { commitOf, guessRemoteBranch, localNameFor, lookUp, notABranch, type Named } from "../worktree/destination.js";
import { refuseIfUsed } from "../worktree/linked.js";
import { Pathspec } from "../worktree/pathspec.js";
import { PatchOptions, restoringTask, selectPatches } from "../worktree/patch-select.js";
import { restorePaths, type RestoreOptions } from "../worktree/restore.js";
import { repoState } from "../worktree/status.js";
import { switchTo, type Destination } from "../worktree/switch.js";

type Command = "checkout" | "switch" | "restore";

const USAGE: Record<Command, string[]> = {
  checkout: ["git checkout [<options>] <branch>", "git checkout [<options>] [<branch>] -- <file>..."],
  switch: ["git switch [<options>] [<branch>]"],
  restore: ["git restore [<options>] [--source=<branch>] <file>..."],
};

/** What was asked for on the command line, by any of the three commands. */
class Request {
  create: BStr | null = null;
  forceCreate: BStr | null = null;
  orphan: BStr | null = null;
  createReflog = false;
  guess: boolean | null = null;
  overlay: boolean | null = null;
  quiet = false;
  progress: boolean | null = null;
  merge = false;
  style: Merge3Options["style"] | null = null;
  /** By --merge itself rather than by --conflict. */
  private asked = false;
  detach = false;
  track: Track | null = null;
  force = false;
  discard = false;
  overwriteIgnored = true;
  otherWorktrees = false;
  stage: 2 | 3 | null = null;
  patch = false;
  ignoreSparse = false;
  source: BStr | null = null;
  staged: boolean | null = null;
  worktree: boolean | null = null;
  skipUnmerged = false;
  /** Just "-b <name>" was given. */
  readonly bare: boolean;
  readonly recurse = new RecurseOption();
  readonly hunks = new PatchOptions();
  readonly from = new PathspecFile();
  readonly options: Options;

  constructor(
    private readonly c: Invocation,
    readonly command: Command,
  ) {
    this.bare = c.args.length === 2 && c.args[0] === "-b";
    const o = (this.options = new Options(c.ctx, USAGE[command]));
    if (command === "checkout") this.declareCheckout(o);
    else if (command === "switch") this.declareSwitch(o);
    else this.declareRestore(o);
  }

  private declareCheckout(o: Options): void {
    o.call("b", "branch", "create and checkout a new branch", (v) => (this.create = v), { noNeg: true });
    o.call("B", "branch", "create/reset and checkout a branch", (v) => (this.forceCreate = v), { noNeg: true });
    o.flag("l", "create reflog for new branch", () => (this.createReflog = true));
    o.bool("guess", "second guess 'git checkout <no-such-branch>' (default)", (v) => (this.guess = v));
    o.bool("overlay", "use overlay mode (default)", (v) => (this.overlay = v));
    this.hunks.declareAdvance(o);
    this.declareShared(o);
    this.declareSwitching(o);
    this.declarePaths(o);
  }

  private declareSwitch(o: Options): void {
    o.str("c,create", "branch", "create and switch to a new branch", (v) => (this.create = v));
    o.str("C,force-create", "branch", "create/reset and switch to a branch", (v) => (this.forceCreate = v));
    o.bool("guess", "second guess 'git switch <no-such-branch>'", (v) => (this.guess = v));
    o.bool("discard-changes", "throw away local modifications", (v) => (this.discard = v));
    this.declareShared(o);
    this.declareSwitching(o);
  }

  private declareRestore(o: Options): void {
    o.str("s,source", "tree-ish", "which tree-ish to checkout from", (v) => (this.source = v));
    o.bool("S,staged", "restore the index", (v) => (this.staged = v));
    o.bool("W,worktree", "restore the working tree (default)", (v) => (this.worktree = v));
    o.bool("ignore-unmerged", "ignore unmerged entries", (v) => (this.skipUnmerged = v));
    o.bool("overlay", "use overlay mode", (v) => (this.overlay = v));
    this.declareShared(o);
    this.declarePaths(o);
  }

  private declareShared(o: Options): void {
    o.bool("q,quiet", "suppress progress reporting", (v) => (this.quiet = v));
    this.recurse.declare(o);
    o.bool("progress", "force progress reporting", (v) => (this.progress = v));
    o.bool("m,merge", "perform a 3-way merge with the new branch", (v) => {
      this.asked = v;
      this.merge = v;
    });
    o.str("conflict", "style", "conflict style (merge, diff3, or zdiff3)", (v) => {
      if (v !== null && v !== "merge" && v !== "diff3" && v !== "zdiff3") throw o.fail(`unknown conflict style '${v}'`);
      this.style = v;
      this.merge = v !== null || this.asked;
    });
  }

  private declareSwitching(o: Options): void {
    o.bool("d,detach", "detach HEAD at named commit", (v) => (this.detach = v));
    o.opt("t,track", "(direct|inherit)", "set branch tracking configuration", (v, off) => {
      if (off) this.track = "never";
      else if (v === null || v === "direct") this.track = "direct";
      else if (v === "inherit") this.track = "inherit";
      else throw o.fail('option `--track\' expects "direct" or "inherit"');
    });
    o.bool("f,force", "force checkout (throw away local modifications)", (v) => (this.force = v), { complete: "never" });
    o.str("orphan", "new-branch", "new unborn branch", (v) => (this.orphan = v));
    o.bool("overwrite-ignore", "update ignored files (default)", (v) => (this.overwriteIgnored = v), { complete: "never" });
    o.bool("ignore-other-worktrees", "do not check if another worktree is using this branch", (v) => (this.otherWorktrees = v));
  }

  private declarePaths(o: Options): void {
    o.flag("2,ours", "checkout our version for unmerged files", () => (this.stage = 2));
    o.flag("3,theirs", "checkout their version for unmerged files", () => (this.stage = 3));
    o.bool("p,patch", "select hunks interactively", (v) => (this.patch = v));
    this.hunks.declareContext(o);
    o.bool("ignore-skip-worktree-bits", "do not limit pathspecs to sparse entries only", (v) => (this.ignoreSparse = v));
    this.from.declare(o);
  }

  /** Name of the branch to make, by whichever option. */
  get newName(): BStr | null {
    return this.create ?? this.forceCreate ?? this.orphan;
  }

  /** The same after checking that there can be such a branch. */
  checkName(repo: Repository): BStr | null {
    const text = this.newName;
    if (text === null) return null;
    if (this.forceCreate === null) return newBranchName(repo, text);
    const name = branchName(repo, text);
    if (name === null) throw badBranchName(repo, `'${text}' is not a valid branch name`);
    // The current branch may be reset, one in use elsewhere may not.
    if (!this.otherWorktrees) refuseIfUsed(repo, `refs/heads/${name}`, { ignoreCurrent: true });
    return name;
  }

  parse(): BStr[] {
    const args = this.options.parse(this.c.args, { keepDashDash: this.command === "checkout" });
    this.check();
    if (this.track !== null && this.newName === null) this.create = this.trackedName(args[0]);
    return args;
  }

  /** With --track or --no-track and no name, the branch is called like the one it follows. */
  private trackedName(arg: BStr | undefined): BStr {
    if (arg === undefined || arg === "--") throw fatal("--track needs a branch name");
    const name = localNameFor(arg);
    if (name === null) throw fatal(`missing branch name; try -${this.command === "switch" ? "c" : "b"}`);
    return name;
  }

  private check(): void {
    const { command } = this;
    this.hunks.check(this.patch);
    const made = [this.create, this.forceCreate, this.orphan].filter((n) => n !== null).length;
    const [b, B] = command === "switch" ? ["-c", "-C"] : ["-b", "-B"];
    if (made > 1) throw fatal(`options '${b}', '${B}', and '--orphan' cannot be used together`);
    if (this.overlay === true && this.patch) throw fatal("options '-p' and '--overlay' cannot be used together");
    if (this.worktree !== null || this.staged !== null || command === "restore") {
      this.worktree ??= this.staged === null;
      this.staged ??= false;
      if (!this.worktree && !this.staged) throw fatal("neither '--staged' or '--worktree' is specified");
    }
  }
}

export async function checkout(c: Invocation): Promise<number> {
  const r = new Request(c, "checkout");
  const words = r.parse();
  const { repo } = c;
  const { at, guessed, paths, explicit } = splitArguments(repo, r, words);
  // Bad path arguments come first.
  if (paths.length) Pathspec.parse(repo, paths);
  if (r.newName !== null && at === null && paths.length === 1) throw fatal(`'${paths[0]}' is not a commit and a branch '${r.newName}' cannot be created from it`);
  if (r.from.file !== null) r.options.exclusive([true, "--pathspec-from-file"], [r.detach, "--detach"], [r.patch, "--patch"]);
  const given = r.from.args(c.ctx, paths, repo);
  const branch = r.checkName(repo);
  if (!explicit && given.length === 0 && !r.patch) return go(repo, r, at, guessed, branch);
  refusePathOptions(r, given, at);
  return restoreFrom(repo, r, at, given, !explicit && !r.quiet && (r.from.file === null || at !== null));
}

export async function switchBranch(c: Invocation): Promise<number> {
  const r = new Request(c, "switch");
  const words = r.parse();
  const { repo } = c;
  if (words.length > 1) throw fatal("only one reference expected");
  const { at, guessed } = splitArguments(repo, r, words);
  const branch = r.checkName(repo);
  return go(repo, r, at, guessed, branch);
}

export async function restore(c: Invocation): Promise<number> {
  const r = new Request(c, "restore");
  const words = r.parse();
  const { repo } = c;
  if (r.from.file !== null) r.options.exclusive([true, "--pathspec-from-file"], [r.patch, "--patch"]);
  const given = r.from.args(c.ctx, words, repo);
  const source = r.source ?? (r.staged ? "HEAD" : null);
  const at = source === null ? null : lookUp(repo, source);
  if (source !== null && at === null) throw fatal(`could not resolve '${source}'`);
  if (given.length === 0 && !r.patch) throw fatal("you must specify path(s) to restore");
  refusePathOptions(r, given, at);
  return restoreFrom(repo, r, at, given, false);
}

interface Split {
  at: Named | null;
  /** Remote-tracking branch to make a branch of the same name from. */
  guessed: { name: BStr; ref: BStr } | null;
  paths: BStr[];
  /** The arguments leave no doubt that paths are meant. */
  explicit: boolean;
}

/** Tell a branch or commit from paths. */
function splitArguments(repo: Repository, r: Request, words: BStr[]): Split {
  const dash = words.indexOf("--");
  const none: Split = { at: null, guessed: null, paths: [], explicit: false };
  if (words.length === 0) return none;
  if (dash === 0) return { ...none, paths: words.slice(1), explicit: words.length > 1 };
  if (dash > 1) throw fatal(`only one reference expected, ${dash} given.`);
  const arg = words[0]!;
  const rest = words.slice(dash === 1 ? 2 : 1);
  const onlyRef = dash === 1 || r.command === "switch";
  const at = lookUp(repo, arg);
  if (at === null) {
    if ((r.guess ?? repo.config.bool("checkout.guess", true)) && r.newName === null && r.track === null && !r.patch && (onlyRef || rest.length === 0)) {
      const isFile = !onlyRef && looksLikePath(repo, arg);
      const ref = guessRemoteBranch(repo, arg, r.command);
      if (ref !== null) {
        if (isFile) throw fatal(`'${arg}' could be both a local file and a tracking branch.\nPlease use -- (and optionally --no-guess) to disambiguate`);
        const { oid } = lookUp(repo, ref)!;
        if (repo.peelTo(oid, "tree") === null) throw fatal(`unable to read tree (${oid})`);
        if (branchName(repo, arg) === null) throw badBranchName(repo, `'${arg}' is not a valid branch name`);
        if (r.detach) throw fatal("'--detach' cannot be used with '-b/-B/--orphan'");
        return { ...none, guessed: { name: arg, ref }, paths: rest };
      }
    }
    if (onlyRef) throw fatal(`invalid reference: ${arg === "-" ? "@{-1}" : arg}`, "REVISION_NOT_FOUND");
    return { ...none, paths: words };
  }
  if (repo.peelTo(at.oid, "tree") === null) throw fatal(`unable to read tree (${at.oid})`);
  if (!onlyRef && rest.length) refuseBoth(repo, arg);
  return { ...none, at, paths: rest, explicit: dash === 1 && rest.length > 0 };
}

/** Options that make no sense together with paths. */
function refusePathOptions(r: Request, paths: readonly BStr[], at: Named | null): void {
  if (r.detach && paths.length === 0) throw fatal("'--detach' cannot be used with updating paths");
  if (r.detach) throw fatal(`git checkout: --detach does not take a path argument '${paths[0]}'`);
  if (r.createReflog) throw fatal("'-l' cannot be used with updating paths");
  if (r.track !== null) throw fatal("'--track' cannot be used with updating paths");
  if ([r.stage !== null, r.force, r.merge].filter(Boolean).length > 1) {
    throw fatal("git checkout: --ours/--theirs, --force and --merge are incompatible when\nchecking out of the index.");
  }
  if (r.patch && (r.force || r.skipUnmerged)) throw fatal(`'${r.force ? "--force" : "--ignore-unmerged"}' cannot be used with updating paths`);
  if (r.skipUnmerged && r.merge) throw fatal("options '--ignore-unmerged' and '-m' cannot be used together");
  if (r.patch && r.merge) throw fatal("options '--merge' and '--patch' cannot be used together");
  if (r.newName !== null) throw fatal(`Cannot update paths and switch to branch '${r.newName}' at the same time.`);
  if (r.staged && r.stage !== null) throw fatal("'--ours' or '--theirs' cannot be used with --staged");
  if (r.staged && r.merge) throw fatal("'--merge' or '--conflict' cannot be used with --staged");
  if (at !== null && (r.stage !== null || r.merge)) throw fatal("'--merge', '--ours', or '--theirs' cannot be used when checking out of a tree");
}

async function restoreFrom(repo: Repository, r: Request, at: Named | null, paths: readonly BStr[], report: boolean): Promise<number> {
  const tree = at === null ? null : repo.peelTo(at.commit ?? at.oid, "tree");
  if (at !== null && tree === null) throw fatal(`unable to read tree (${at.oid})`);
  if (r.patch) {
    const isHead = at !== null && (at.name === "HEAD" || at.name === "@");
    await selectPatches(repo, restoringTask(tree, isHead, r.staged ?? at !== null, r.worktree ?? r.staged === null), paths, r.hunks);
    return 0;
  }
  const o: RestoreOptions = {
    tree,
    staged: r.staged ?? true,
    worktree: r.worktree ?? true,
    overlay: r.overlay ?? r.command === "checkout",
    stage: r.stage,
    merge: r.merge,
    style: r.style,
    skipUnmerged: r.force || r.skipUnmerged,
    ignoreSparse: r.ignoreSparse,
    recurse: r.recurse.on(repo),
    report,
    quiet: r.quiet,
    origin: at === null ? {} : originOf(repo, at.name, at.commit ?? at.oid),
    progress: showsProgress(repo, r),
  };
  const outcome = restorePaths(repo, paths, o);
  if (outcome === "refused") return 1;
  const head = repo.head() ?? repo.algo.nullOid;
  const hook = (await repo.hook("post-checkout", [head, head, "0"])) ?? 0;
  return outcome === "failed" ? 255 : outcome === "incomplete" ? 1 : hook;
}

/** Commands that cannot go on once another branch is checked out. */
function refuseUnfinished(repo: Repository): void {
  const s = repoState(repo);
  const [what, how] = s.merging
    ? ["while merging", "git merge --quit"]
    : s.applying
      ? ["in the middle of an am session", "git am --quit"]
      : s.interactiveRebase || s.rebasing
        ? ["while rebasing", "git rebase --quit"]
        : s.cherryPick !== null
          ? ["while cherry-picking", "git cherry-pick --quit"]
          : s.revert !== null
            ? ["while reverting", "git revert --quit"]
            : [null, null];
  if (what !== null) throw fatal(`cannot switch branch ${what}\nConsider "${how}" or "git worktree add".`, "IN_PROGRESS");
  if (s.bisecting) repo.ctx.warning("you are switching branch while bisecting");
}

/** Switch branches, detach HEAD, or just look at the files again. */
async function go(repo: Repository, r: Request, at: Named | null, guessed: Split["guessed"], branch: BStr | null): Promise<number> {
  const making = branch !== null;
  if (r.overlay !== null) throw fatal("'--[no]-overlay' cannot be used with switching branches");
  if (r.stage !== null) throw fatal(at || guessed || making || r.detach ? "'--ours/--theirs' cannot be used with switching branches" : "'--ours/--theirs' needs the paths to check out");
  if (r.force && r.merge) throw fatal("'-f' cannot be used with '-m'");
  if (r.discard && r.merge) throw fatal("'--discard-changes' cannot be used with '--merge'");
  if (r.detach && making) throw fatal("'--detach' cannot be used with '-b/-B/--orphan'");
  if (r.orphan !== null) {
    if (r.track !== null) throw fatal("'--orphan' cannot be used with '-t'");
    if (at !== null && r.command === "switch") throw fatal("'--orphan' cannot take <start-point>");
  }
  const to = destination(repo, r, at, guessed, branch);
  if (r.command === "switch") refuseUnfinished(repo);
  const force = r.force || r.discard;
  return switchTo(repo, to, {
    quiet: r.quiet,
    force,
    merge: r.merge,
    style: r.style,
    keepIgnored: !r.overwriteIgnored,
    headOnly: !at && !guessed && keepsFiles(repo, r),
    stay: !making && !r.detach && !guessed && (at === null || (at.name === "HEAD" && at.branch === null)),
    explain: !r.detach && !making,
    recurse: r.recurse.on(repo),
    origin: to.commit === null ? {} : originOf(repo, at?.name ?? null, to.commit),
    progress: showsProgress(repo, r),
  });
}

const showsProgress = ({ ctx }: Repository, r: Request): boolean => r.progress ?? (!r.quiet && ctx.stderr.isTTY);

/** Without a start point, whether index and files are not even looked at. */
function keepsFiles(repo: Repository, r: Request): boolean {
  if (r.command === "switch") return r.orphan === null || repo.head() === null;
  return r.bare || (r.newName !== null && repo.head() === null);
}

function destination(repo: Repository, r: Request, at: Named | null, guessed: Split["guessed"], branch: BStr | null): Destination {
  const head = repo.head();
  if (guessed) return { name: guessed.name, branch: guessed.name, commit: commitOf(lookUp(repo, guessed.ref)!), create: { start: guessed.ref, track: "remote" } };
  const commit = at ? commitOf(at) : head;
  if (branch !== null && r.orphan !== null) {
    return { name: branch, branch, commit: r.command === "switch" ? null : commit, orphan: { createReflog: r.createReflog } };
  }
  if (branch !== null) {
    const force = r.forceCreate !== null;
    if (commit === null) return { name: branch, branch, commit, orphan: {}, note: "checkout -b" };
    return { name: branch, branch, commit, create: { start: at?.name ?? "HEAD", force, track: r.track ?? undefined, createReflog: r.createReflog, quiet: r.quiet } };
  }
  if (at === null && r.command === "switch" && !r.detach) throw fatal("missing branch or commit argument");
  if (commit === null) throw fatal("You are on a branch yet to be born");
  if (at === null) {
    return { name: "HEAD", branch: null, commit };
  }
  if (r.command === "switch" && !r.detach && at.branch === null) throw notABranch(repo, at);
  if (r.detach || at.branch === null) return { name: at.name, branch: null, commit };
  if (!r.otherWorktrees) refuseIfUsed(repo, `refs/heads/${at.branch}`, { ignoreCurrent: true });
  return { name: at.name, branch: at.branch, commit };
}
