import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import type { Oid } from "../objects/hash.js";
import { branchName, createBranch, trackSetting } from "../refs/branch.js";
import type { Repository } from "../repository.js";
import { revisions } from "../revision/parse.js";
import { remotesOf } from "../transport/remote.js";
import { advise } from "../util/advice.js";
import type { BStr } from "../util/bytes.js";
import { parseExpiry } from "../util/date.js";
import { ExitError, fatal, GitError } from "../util/errors.js";
import { basename } from "../util/paths.js";
import { quotePath } from "../util/quote.js";
import { displayWidth } from "../util/width.js";
import { guessRemoteBranch, lookUp, type Named } from "../worktree/destination.js";
import { addWorktree } from "../worktree/linked-add.js";
import { lockWorktree, moveWorktree, pruneWorktrees, removeWorktree, repairGitFiles, repairRecord, unlockWorktree } from "../worktree/linked-edit.js";
import { listWorktrees, refuseIfUsed, type LinkedWorktree } from "../worktree/linked.js";

const ADD = `git worktree add [-f] [--detach] [--checkout] [--lock [--reason <string>]]
                 [--orphan] [(-b | -B) <new-branch>] <path> [<commit-ish>]`;
const LIST = "git worktree list [-v | --porcelain [-z]]";
const LOCK = "git worktree lock [--reason <string>] <worktree>";
const MOVE = "git worktree move <worktree> <new-path>";
const PRUNE = "git worktree prune [-n] [-v] [--expire <expire>]";
const REMOVE = "git worktree remove [-f] <worktree>";
const REPAIR = "git worktree repair [<path>...]";
const UNLOCK = "git worktree unlock <worktree>";

type Sub = (c: Invocation, args: BStr[]) => number | Promise<number>;

export function worktree(c: Invocation): number | Promise<number> {
  let run: Sub | null = null;
  const p = new Options(c.ctx, [ADD, LIST, LOCK, MOVE, PRUNE, REMOVE, REPAIR, UNLOCK]);
  for (const [name, f] of Object.entries({ add, prune, list, lock, unlock, move, remove, repair })) p.sub(name, () => (run = f));
  const rest = p.parse(c.args);
  return run!(c, rest);
}

/** The arguments, when there are as many as the subcommand takes. */
function exactly(p: Options, args: BStr[], least: number, most = least): BStr[] {
  if (args.length < least || args.length > most) throw p.usageError();
  return args;
}

// ---- add

interface Wish {
  branch: BStr | null;
  reset: BStr | null;
  detach: boolean;
  orphan: boolean;
  force: number;
  checkout: boolean;
  lock: boolean;
  reason: BStr | null;
  quiet: boolean;
  track: boolean | null;
  guess: boolean | null;
  relative: boolean | null;
}

const add: Sub = (c, args) => {
  const o: Wish = { branch: null, reset: null, detach: false, orphan: false, force: 0, checkout: true, lock: false, reason: null, quiet: false, track: null, guess: null, relative: null };
  const p = new Options(c.ctx, [ADD])
    .count("f,force", "checkout <branch> even if already checked out in other worktree", () => o.force, (n) => (o.force = n))
    .str("b", "branch", "create a new branch", (v) => (o.branch = v))
    .str("B", "branch", "create or reset a branch", (v) => (o.reset = v))
    .bool("orphan", "create unborn branch", (v) => (o.orphan = v))
    .bool("d,detach", "detach HEAD at named commit", (v) => (o.detach = v))
    .bool("checkout", "populate the new working tree", (v) => (o.checkout = v))
    .bool("lock", "keep the new working tree locked", (v) => (o.lock = v))
    .str("reason", "string", "reason for locking", (v) => (o.reason = v))
    .bool("q,quiet", "suppress progress reporting", (v) => (o.quiet = v))
    .bool("track", "set up tracking mode (see git-branch(1))", (v) => (o.track = v))
    .bool("guess-remote", "try to match the new branch name with a remote-tracking branch", (v) => (o.guess = v))
    .bool("relative-paths", "use relative paths for worktrees", (v) => (o.relative = v));
  const rest = p.parse(args);
  if ((o.branch !== null ? 1 : 0) + (o.reset !== null ? 1 : 0) + (o.detach ? 1 : 0) > 1) throw fatal("options '-b', '-B', and '--detach' cannot be used together", "INVALID_ARGUMENT");
  p.exclusive([o.orphan, "--orphan"], [o.detach, "--detach"]);
  checkOrphan(p, o);
  if (o.orphan && rest.length > 1) throw fatal("option '--orphan' and commit-ish cannot be used together", "INVALID_ARGUMENT");
  if (o.reason !== null && !o.lock) throw fatal("the option '--reason' requires '--lock'", "INVALID_ARGUMENT");
  const [path, start] = exactly(p, rest, 1, 2) as [BStr, BStr | undefined];
  return new Adder(c, p, o, path, start ?? null).run();
};

function checkOrphan(p: Options, o: Wish): void {
  p.exclusive([o.orphan, "--orphan"], [o.track !== null, "--track"]);
  p.exclusive([o.orphan, "--orphan"], [!o.checkout, "--no-checkout"]);
}

/** Works out what a new work tree is to have, says so and makes it. */
class Adder {
  private readonly repo: Repository;
  /** What to check out, as the user could have said it. */
  private start: BStr;
  private branch: BStr | null;

  constructor(
    private readonly c: Invocation,
    private readonly options: Options,
    private readonly o: Wish,
    private readonly path: BStr,
    private readonly given: BStr | null,
  ) {
    this.repo = c.repo;
    this.start = given === "-" ? "@{-1}" : (given ?? "HEAD");
    this.branch = o.branch ?? o.reset;
  }

  async run(): Promise<number> {
    const { o, repo, c } = this;
    const { ctx } = c;
    trackSetting(repo, undefined);
    if (o.reset !== null && o.force === 0 && this.exists(o.reset)) refuseIfUsed(repo, `refs/heads/${o.reset}`);
    if (o.orphan) this.branch ??= basename(ctx.abs(this.path));
    else if (this.branch === null && !o.detach) this.guess();
    else if (this.branch !== null && this.given === null && this.hasNothing()) this.inferOrphan();

    if (o.orphan) {
      this.announce(null);
      return this.make(null, this.branch!);
    }
    const at = this.find();
    this.announce(at);
    if (this.branch !== null) {
      return this.make(at.commit, this.makeBranch(this.branch));
    }
    if (o.track !== null) throw fatal("--[no-]track can only be used if a new branch is created", "INVALID_ARGUMENT");
    return this.make(at.commit, o.detach ? null : at.branch);
  }
  private exists(branch: BStr): boolean {
    return branchName(null, branch) !== null && this.repo.refs.oid(`refs/heads/${branch}`) !== null;
  }

  /** Without a branch or commit, the name of the directory says what is meant; a commit nobody knows may be a branch of a remote. */
  private guess(): void {
    const { repo, o } = this;
    if (this.given !== null) {
      if (this.commit() !== null) return;
      const remote = guessRemoteBranch(repo, this.start, "worktree add");
      if (remote !== null) this.follow(this.start, remote);
      return;
    }
    const name = basename(repo.ctx.abs(this.path));
    if (this.exists(name)) {
      this.start = name;
      return;
    }
    this.branch = name;
    const guess = o.guess ?? repo.config.bool("worktree.guessremote", false);
    const remote = guess ? guessRemoteBranch(repo, name, "worktree add") : null;
    if (remote !== null) return this.follow(name, remote);
    if (!this.hasNothing()) return;
    if (guess) {
      if (repo.refs.list("refs/remotes/").length > 0) return;
      if (o.force === 0 && remotesOf(repo).all().length > 0) {
        throw fatal("No local or remote refs exist despite at least one remote\npresent, stopping; use 'add -f' to override or fetch a remote first");
      }
    }
    this.inferOrphan();
  }
  private follow(name: BStr, remote: BStr): void {
    this.branch = name;
    this.start = remote;
  }

  private headIsBorn(): boolean {
    try {
      return this.repo.refs.oid("HEAD") !== null;
    } catch {
      return false;
    }
  }
  /** No commit that a new branch could start at. */
  private hasNothing(): boolean {
    return !this.headIsBorn() && this.repo.refs.list("refs/heads/").length === 0;
  }
  private inferOrphan(): void {
    const { o, c } = this;
    if (!o.quiet) c.ctx.err("No possible source branch, inferring '--orphan'\n");
    o.orphan = true;
    checkOrphan(this.options, o);
  }

  /** What the start is; objects of other types get an error. */
  private commit(): (Named & { commit: Oid }) | null {
    const { repo, start, c } = this;
    const at = lookUp(repo, start, true);
    if (at === null) return null;
    if (at.commit !== null && repo.peelTo(at.commit, "commit") !== null) return at as Named & { commit: Oid };
    const type = repo.odb.typeOf(at.oid);
    if (type) c.ctx.error(`object ${at.oid} is a ${type}, not a commit`);
    return null;
  }

  private find(): Named & { commit: Oid } {
    const { repo, start, o, c } = this;
    const at = this.commit();
    if (at !== null) return at;
    if (start === "HEAD" && !o.quiet) {
      if (!this.headIsBorn() && repo.refs.list("refs/heads/").length > 0) c.ctx.warning("HEAD points to an invalid (or orphaned) reference.\n");
      if (this.given === null) this.adviseOrphan();
    }
    throw fatal(`invalid reference: ${start}`, "REVISION_NOT_FOUND");
  }
  private adviseOrphan(): void {
    const { repo, o } = this;
    const name = o.branch ?? o.reset;
    const text = `If you meant to create a worktree containing a new unborn branch
(branch with no commits) for this repository, you can do so
using the --orphan flag:

    git worktree add --orphan ${name === null ? "" : `-b ${name} `}${this.path}
`;
    advise(repo.ctx, repo.config, "worktreeAddOrphan", text);
  }

  private announce(at: (Named & { commit: Oid }) | null): void {
    const { repo, o, branch, start, c } = this;
    if (o.quiet) return;
    const say = (what: BStr): void => c.ctx.err(`Preparing worktree (${what})\n`);
    const short = (oid: Oid): BStr => revisions(repo).abbrev(oid);
    if (branch !== null) {
      const old = o.reset !== null && this.exists(branch) ? repo.refs.oid(`refs/heads/${branch}`) : null;
      return say(old === null ? `new branch '${branch}'` : `resetting branch '${branch}'; was at ${short(old)}`);
    }
    if (at!.branch !== null && !o.detach) say(`checking out '${start}'`);
    else say(`detached HEAD ${short(at!.commit)}`);
  }

  private makeBranch(name: BStr): BStr {
    const { repo, o } = this;
    try {
      return createBranch(repo, name, this.start, { force: o.reset !== null, track: o.track === null ? undefined : o.track ? "direct" : "never", quiet: o.quiet });
    } catch (e) {
      if (e instanceof GitError) throw new GitError(e.code, e.message, { advice: e.advice, exitCode: 255, cause: e });
      if (e instanceof ExitError) throw new ExitError(255);
      throw e;
    }
  }

  /** `branch` is new when there is no commit. */
  private make(commit: Oid | null, branch: BStr | null): Promise<number> {
    const { o, repo, c } = this;
    return addWorktree(repo, {
      path: this.path,
      name: this.start,
      commit,
      branch,
      force: o.force,
      checkout: o.checkout,
      lock: o.lock ? (o.reason ?? "added with --lock") : null,
      relativePaths: o.relative ?? undefined,
      quiet: o.quiet,
      progress: !o.quiet && c.ctx.stderr.isTTY,
    });
  }
}

// ---- list

const list: Sub = (c, args) => {
  const { ctx } = c;
  let porcelain = false;
  let verbose = 0;
  let nul = false;
  let expire: number | undefined;
  const p = new Options(ctx, [LIST])
    .bool("porcelain", "machine-readable output", (v) => (porcelain = v))
    .count("v,verbose", "show extended annotations and reasons, if available", () => verbose, (n) => (verbose = n));
  expiry(c, p, "add 'prunable' annotation to missing worktrees older than <time>", (t) => (expire = t));
  p.bool("z", "terminate records with a NUL character", (v) => (nul = v));
  exactly(p, p.parse(args), 0);
  p.exclusive([verbose > 0, "--verbose"], [porcelain, "--porcelain"]);
  if (nul && !porcelain) throw fatal("the option '-z' requires '--porcelain'", "INVALID_ARGUMENT");
  const { repo } = c;
  const all = listWorktrees(repo, { expire });
  if (porcelain) for (const w of all) ctx.out(record(repo, w, nul));
  else table(repo, all, verbose > 0);
  return 0;
};

function record(repo: Repository, w: LinkedWorktree, nul: boolean): BStr {
  const end = nul ? "\0" : "\n";
  const lines = [`worktree ${w.path}`];
  if (w.bare) lines.push("bare");
  else {
    lines.push(`HEAD ${w.head ?? repo.algo.nullOid}`);
    if (w.detached) lines.push("detached");
    else if (w.branch !== null) lines.push(`branch ${w.branch}`);
  }
  const note = (name: string, why: BStr | null): void => {
    if (why !== null) lines.push(why === "" ? name : `${name} ${nul ? why : quotePath(why)}`);
  };
  note("locked", w.locked);
  note("prunable", w.prunable);
  return lines.map((l) => l + end).join("") + end;
}

function table(repo: Repository, all: readonly LinkedWorktree[], verbose: boolean): void {
  const rev = revisions(repo);
  const rows = all.map((w) => ({ w, path: quotePath(w.path, repo.config.bool("core.quotepath", true)), id: w.head === null ? repo.algo.nullOid.slice(0, rev.abbrev(repo.algo.nullOid).length) : rev.abbrev(w.head) }));
  const wide = Math.max(...rows.map((r) => displayWidth(r.path)));
  const idWide = Math.max(...rows.map((r) => r.id.length));
  for (const { w, path, id } of rows) {
    let line = path + " ".repeat(wide - displayWidth(path) + 1);
    if (w.bare) line += "(bare)";
    else line += `${id.padEnd(idWide)} ${w.detached ? "(detached HEAD)" : w.branch !== null ? `[${w.branch.replace(/^refs\/heads\//, "")}]` : "(error)"}`;
    for (const [name, why] of [["locked", w.locked], ["prunable", w.prunable]] as const) {
      if (why !== null) line += verbose && why !== "" ? `\n\t${name}: ${why}` : ` ${name}`;
    }
    repo.ctx.out(line + "\n");
  }
}

/** The option for how old things have to be. */
function expiry(c: Invocation, p: Options, help: string, set: (time: number) => void): void {
  p.call("expire", "expiry-date", help, (v, off) => {
    const t = off ? 0 : parseExpiry(v, c.ctx.clock);
    if (t === null) throw fatal(`malformed expiration date '${v}'`, "INVALID_ARGUMENT");
    set(t);
  });
}

// ---- the others

const prune: Sub = (c, args) => {
  let dryRun = false;
  let verbose = false;
  let expire: number | undefined;
  const p = new Options(c.ctx, [PRUNE])
    .bool("n,dry-run", "do not remove, show only", (v) => (dryRun = v))
    .bool("v,verbose", "report pruned working trees", (v) => (verbose = v));
  expiry(c, p, "prune missing working trees older than <time>", (t) => (expire = t));
  exactly(p, p.parse(args), 0);
  pruneWorktrees(c.repo, { dryRun, expire, onPrune: (id, why) => (dryRun || verbose) && c.ctx.err(`Removing worktrees/${id}: ${why}\n`) });
  return 0;
};

const lock: Sub = (c, args) => {
  let reason: BStr = "";
  const p = new Options(c.ctx, [LOCK]).str("reason", "string", "reason for locking", (v) => (reason = v ?? ""));
  const [name] = exactly(p, p.parse(args), 1);
  lockWorktree(c.repo, name!, reason);
  return 0;
};

const unlock: Sub = (c, args) => {
  const p = new Options(c.ctx, [UNLOCK]);
  const [name] = exactly(p, p.parse(args), 1);
  unlockWorktree(c.repo, name!);
  return 0;
};

const move: Sub = (c, args) => {
  let force = 0;
  let relativePaths: boolean | undefined;
  const p = new Options(c.ctx, [MOVE])
    .count("f,force", "force move even if worktree is dirty or locked", () => force, (n) => (force = n))
    .bool("relative-paths", "use relative paths for worktrees", (v) => (relativePaths = v));
  const [from, to] = exactly(p, p.parse(args), 2);
  moveWorktree(c.repo, from!, to!, { force, relativePaths });
  return 0;
};

const remove: Sub = (c, args) => {
  let force = 0;
  const p = new Options(c.ctx, [REMOVE]).count("f,force", "force removal even if worktree is dirty or locked", () => force, (n) => (force = n));
  const [name] = exactly(p, p.parse(args), 1);
  removeWorktree(c.repo, name!, force);
  return 0;
};

const repair: Sub = (c, args) => {
  const { ctx } = c;
  let useRelative: boolean | undefined;
  const p = new Options(ctx, [REPAIR]).bool("relative-paths", "use relative paths for worktrees", (v) => (useRelative = v));
  const paths = p.parse(args);
  let status = 0;
  const report = {
    fixed: (what: BStr, path: BStr): void => ctx.err(`repair: ${what}: ${path}\n`),
    failed: (what: BStr, path: BStr): void => {
      ctx.error(`${what}: ${path}`);
      status = 1;
    },
  };
  for (const path of paths.length ? paths : ["."]) repairRecord(c.repo, path, report, useRelative);
  repairGitFiles(c.repo, report, useRelative);
  return status;
};
