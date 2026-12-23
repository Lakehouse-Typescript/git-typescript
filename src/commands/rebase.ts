import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import { warnAutoComment } from "../commit/comment.js";
import { TrailerConfig } from "../commit/trailers.js";
import { parseBool } from "../config/config.js";
import { checkDiffConfig } from "../diff/config.js";
import { configuredCleanup } from "../sequencer/message.js";
import { resumeRebase, type RebaseAction } from "../sequencer/rebase-resume.js";
import { RebaseOptions } from "../sequencer/rebase-state.js";
import type { Context } from "../context.js";
import { startRebase, type RebaseRequest } from "../sequencer/rebase-start.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { ExitError, fatal } from "../util/errors.js";
import { exists } from "../util/fsutil.js";

const USAGE = [
  "git rebase [-i] [options] [--exec <cmd>] [--onto <newbase> | --keep-base] [<upstream> [<branch>]]",
  "git rebase [-i] [options] [--exec <cmd>] [--onto <newbase>] --root [<branch>]",
  "git rebase --continue | --abort | --skip | --edit-todo",
];

type Empty = "drop" | "keep" | "stop";

/** The command line, before anything is decided. */
class Given {
  action: RebaseAction | null = null;
  onto: BStr | null = null;
  keepBase = false;
  verify = true;
  quiet = false;
  verbose = false;
  stat = false;
  signOff = false;
  trailers: BStr[] = [];
  committerDate = false;
  resetDate = false;
  context: BStr[] = [];
  ignoreWhitespace = false;
  whitespace: BStr[] = [];
  force = false;
  backend: "apply" | "merge" | null = null;
  interactive = false;
  rerere: boolean | null = null;
  empty: Empty | null = null;
  keepEmpty: boolean | null = null;
  autosquash: boolean | null = null;
  updateRefs: boolean | null = null;
  sign: BStr | false | null = null;
  autostash = false;
  execs: BStr[] = [];
  merges: RebaseRequest["merges"] | null = null;
  forkPoint: boolean | null = null;
  strategy: BStr | null = null;
  strategyOptions: BStr[] = [];
  root = false;
  reschedule: boolean | null = null;
  reapply: boolean | null = null;
}

function mergesMode(ctx: Context, v: BStr | null): RebaseRequest["merges"] {
  if (v === "") {
    ctx.warning("--rebase-merges with an empty string argument is deprecated and will stop working in a future version of Git. Use --rebase-merges without an argument instead, which does the same thing.");
    return "no-cousins";
  }
  if (v === null || v === "no-rebase-cousins") return "no-cousins";
  if (v === "rebase-cousins") return "cousins";
  throw fatal(`Unknown rebase-merges mode: ${v}`);
}

function emptyMode(ctx: Context, v: BStr): Empty {
  if (v === "ask") {
    ctx.warning("--empty=ask is deprecated; use '--empty=stop' instead.");
    return "stop";
  }
  if (v === "drop" || v === "keep" || v === "stop") return v;
  throw fatal(`unrecognized empty type '${v}'; valid values are "drop", "keep", and "stop".`);
}

function declare(c: Invocation, g: Given): Options {
  const p = new Options(c.ctx, USAGE);
  const use = (backend: "apply" | "merge"): void => {
    if (g.backend !== null && g.backend !== backend) throw clash();
    g.backend = backend;
  };
  const mode = (a: RebaseAction, help: string): void => void p.mode(a, help, () => (g.action = a));
  p.str("onto", "revision", "rebase onto given branch instead of upstream", (v) => (g.onto = v));
  p.bool("keep-base", "use the merge-base of upstream and branch as the current base", (v) => (g.keepBase = v));
  p.flag("no-verify", "allow pre-rebase hook to run", () => (g.verify = false));
  p.flag("verify", "opposite of --no-verify", () => (g.verify = true));
  const talk = (on: boolean): void => void ([g.quiet, g.verbose, g.stat] = [!on, on, on]);
  p.bool("q,quiet", "be quiet. implies --no-stat", (v) => talk(!v));
  p.bool("v,verbose", "display a diffstat of what changed upstream", talk);
  p.flag("n,no-stat", "do not show diffstat of what changed upstream", () => (g.stat = false));
  p.flag("stat", "opposite of --no-stat", () => (g.stat = true));
  p.str("trailer", "trailer", "add custom trailer(s)", (v) => (v === null ? (g.trailers = []) : g.trailers.push(v)));
  p.bool("signoff", "add a Signed-off-by trailer to each commit", (v) => (g.signOff = v));
  p.bool("committer-date-is-author-date", "make committer date match author date", (v) => (g.committerDate = v));
  p.bool("reset-author-date", "ignore author date and use current date", (v) => (g.resetDate = v));
  p.bool("ignore-date", "synonym of --reset-author-date", (v) => (g.resetDate = v), { hidden: true });
  p.call("C", "n", "passed to 'git apply'", (v) => void g.context.push(v));
  p.bool("ignore-whitespace", "ignore changes in whitespace", (v) => (g.ignoreWhitespace = v));
  p.str("whitespace", "action", "passed to 'git apply'", (v) => (v === null ? (g.whitespace = []) : g.whitespace.push(v)));
  p.bool("f,force-rebase", "cherry-pick all commits, even if unchanged", (v) => (g.force = v));
  p.flag("no-ff", "cherry-pick all commits, even if unchanged", () => (g.force = true));
  p.flag("ff", "opposite of --no-ff", () => (g.force = false));
  mode("continue", "continue");
  mode("skip", "skip current patch and continue");
  mode("abort", "abort and check out the original branch");
  mode("quit", "abort but keep HEAD where it is");
  mode("edit-todo", "edit the todo list during an interactive rebase");
  mode("show-current-patch", "show the patch file being applied or merged");
  p.flag("apply", "use apply strategies to rebase", () => use("apply"));
  p.flag("m,merge", "use merging strategies to rebase", () => use("merge"));
  p.flag("i,interactive", "let the user edit the list of commits to rebase", () => {
    use("merge");
    g.interactive = true;
  });
  p.bool("p,preserve-merges", "(REMOVED) was: try to recreate merges instead of ignoring them", (v) => {
    if (v) throw fatal("--preserve-merges was replaced by --rebase-merges\nNote: Your `pull.rebase` configuration may also be set to 'preserve',\nwhich is no longer supported; use 'merges' instead");
  }, { hidden: true });
  p.bool("rerere-autoupdate", "update the index with reused conflict resolution if possible", (v) => (g.rerere = v));
  p.call("empty", "(drop|keep|stop)", "how to handle commits that become empty", (v) => (g.empty = emptyMode(c.ctx, v)), { hint: "(drop|keep|stop)", noNeg: true });
  p.bool("k,keep-empty", "keep commits which start empty", (v) => {
    if (g.backend === "apply") throw needsMerge(v ? "--keep-empty" : "--no-keep-empty");
    g.backend = "merge";
    g.keepEmpty = v;
  }, { hidden: true });
  p.bool("autosquash", "move commits that begin with squash!/fixup! under -i", (v) => (g.autosquash = v));
  p.bool("update-refs", "update branches that point to commits that are being rebased", (v) => (g.updateRefs = v));
  p.opt("S,gpg-sign", "key-id", "GPG-sign commits", (v, off) => (g.sign = off ? false : (v ?? "")));
  p.bool("autostash", "automatically stash/stash pop before and after", (v) => (g.autostash = v));
  p.str("x,exec", "exec", "add exec lines after each commit of the editable list", (v) => (v === null ? (g.execs = []) : g.execs.push(v)));
  p.bool("allow-empty-message", "allow rebasing commits with empty messages", () => undefined, { hidden: true });
  p.opt("r,rebase-merges", "mode", "try to rebase merges instead of skipping them", (v, off) => (g.merges = off ? false : mergesMode(c.ctx, v)));
  p.bool("fork-point", "use 'merge-base --fork-point' to refine upstream", (v) => (g.forkPoint = v));
  p.str("s,strategy", "strategy", "use the given merge strategy", (v) => (g.strategy = v));
  p.str("X,strategy-option", "option", "pass the argument through to the merge strategy", (v) => (v === null ? (g.strategyOptions = []) : g.strategyOptions.push(v)));
  p.bool("root", "rebase all reachable commits up to the root(s)", (v) => (g.root = v));
  p.bool("reschedule-failed-exec", "automatically re-schedule any `exec` that fails", (v) => (g.reschedule = v));
  p.bool("reapply-cherry-picks", "apply all changes, even those already present upstream", (v) => (g.reapply = v));
  return p;
}

/** Settings that the command line can override. */
interface Defaults {
  autosquash: boolean;
  updateRefs: boolean;
  merges: RebaseRequest["merges"];
  backend: BStr;
}

function configure(repo: Repository, g: Given): Defaults {
  const { config } = repo;
  checkDiffConfig(config, false);
  configuredCleanup(repo);
  g.stat = config.bool("rebase.stat", false);
  g.autostash = config.bool("rebase.autostash", false);
  g.forkPoint = config.bool("rebase.forkpoint") === false ? false : null;
  if (config.bool("commit.gpgsign", false)) g.sign = "";
  const merges = config.get("rebase.rebasemerges");
  const backend = config.get("rebase.backend");
  return {
    autosquash: config.bool("rebase.autosquash", false),
    updateRefs: config.bool("rebase.updaterefs", false),
    merges: merges === null ? false : configuredMerges(repo.ctx, merges),
    backend: backend ?? "merge",
  };
}
function configuredMerges(ctx: Context, v: BStr): RebaseRequest["merges"] {
  const b = parseBool(v);
  return b === null ? mergesMode(ctx, v) : b ? "no-cousins" : false;
}

/** Refuse to start while something else is going on. */
function refuseInProgress(repo: Repository): void {
  for (const dir of ["rebase-apply", "rebase-merge"]) {
    if (!exists(repo.ctx.fs, repo.gitPath(dir))) continue;
    throw fatal(`It seems that there is already a ${dir} directory, and
I wonder if you are in the middle of another rebase.  If that is the
case, please try
\tgit rebase (--continue | --abort | --skip)
If that is not the case, please
\trm -fr "${repo.shownGitPath(dir)}"
and run me again.  I am stopping in case you still have something
valuable there.
`);
  }
}

export async function rebase(c: Invocation): Promise<number> {
  const { ctx, repo } = c;
  const g = new Given();
  const p = declare(c, g);
  const defaults = c.args.length === 1 && c.args[0] === "-h" ? null : configure(repo, g);
  if (defaults) warnAutoComment(repo);
  if (exists(ctx.fs, repo.gitPath("rebase-apply/applying"))) throw fatal("It looks like 'git am' is in progress. Cannot rebase.");
  const running = (["apply", "merge"] as const).find((b) => exists(ctx.fs, repo.gitPath(`rebase-${b}`)));
  if (running) g.backend = running;
  const args = p.parse(c.args);
  if (args.length > (g.root ? 1 : 2) || (g.action !== null && c.args.length !== 1)) throw p.usageError();
  if (g.action !== null) return resumeRebase(repo, g.action);
  if (g.keepBase && g.onto !== null) throw together("--keep-base", "--onto");
  if (g.keepBase && g.root) throw together("--keep-base", "--root");
  if (g.root && g.forkPoint) throw together("--root", "--fork-point");
  refuseInProgress(repo);
  return startRebase(repo, decide(repo, g, defaults!, args));
}

const clash = (): Error => fatal("apply options and merge options cannot be used together");
const needsMerge = (option: string): Error => fatal(`${option} requires the merge backend`);
const configured = (key: string, option: string): Error => fatal(`apply options are incompatible with rebase.${key}.  Consider adding ${option}`);
const together = (a: string, b: string): Error => fatal(`options '${a}' and '${b}' cannot be used together`);

function decide(repo: Repository, g: Given, d: Defaults, args: readonly BStr[]): RebaseRequest {
  const o = new RebaseOptions();
  for (const t of g.trailers) checkTrailer(repo, t);
  const mail: BStr[] = [];
  for (const n of g.context) {
    if (!/^\d+$/.test(n)) throw fatal("switch `C' expects a numerical value");
    mail.push(`-C${n}`);
  }
  for (const w of g.whitespace) {
    if (!["warn", "nowarn", "error", "error-all", "fix", "strip"].includes(w)) throw fatal(`Invalid whitespace option: '${w}'`);
    mail.push(`--whitespace=${w}`);
  }
  for (const x of g.execs) {
    if (/^[ \t\n]*$/.test(x)) throw failure(repo, "empty exec command");
    if (x.includes("\n")) throw failure(repo, "exec commands cannot contain newlines");
  }
  const backend = chooseBackend(g, d, mail.length > 0);
  // Fixing white space changes every commit, so there is no point in looking whether anything is new.
  const fixes = g.whitespace.some((w) => w === "fix" || w === "strip");
  const force = g.force || g.committerDate || g.resetDate || g.signOff || g.trailers.length > 0;
  if (g.quiet) mail.unshift("-q");
  if (g.signOff) mail.push("--signoff");
  if (g.committerDate) mail.push("--committer-date-is-author-date");
  if (g.resetDate) mail.push("--ignore-date");
  if (g.ignoreWhitespace) mail.push("--ignore-whitespace");
  if (g.rerere !== null) mail.push(g.rerere ? "--rerere-autoupdate" : "--no-rerere-autoupdate");
  if (g.sign !== null) mail.push(g.sign === false ? "--no-gpg-sign" : `-S${g.sign}`);

  const empty = g.empty ?? (g.interactive ? "stop" : g.execs.length ? "keep" : "drop");
  o.dropRedundant = empty === "drop";
  o.keepRedundant = empty === "keep";
  Object.assign(o, { quiet: g.quiet, verbose: g.verbose, committerDateIsAuthorDate: g.committerDate, ignoreDate: g.resetDate, signOff: g.signOff, trailers: g.trailers, sign: g.sign, rerereAutoupdate: g.rerere, reschedule: g.reschedule ?? repo.config.bool("rebase.reschedulefailedexec", false) });
  o.strategyOptions = g.ignoreWhitespace ? ["ignore-space-change", ...g.strategyOptions] : g.strategyOptions;
  o.strategy = g.strategy ?? (o.strategyOptions.length ? "ort" : null);
  return {
    upstream: g.root ? null : (args[0] ?? null), branch: (g.root ? args[0] : args[1]) ?? null, onto: g.onto, keepBase: g.keepBase, root: g.root, backend,
    interactive: g.interactive, autosquash: g.autosquash ?? (g.interactive && d.autosquash), merges: g.merges ?? d.merges, execs: g.execs, updateRefs: g.updateRefs ?? d.updateRefs,
    keepEmpty: g.keepEmpty ?? true, reapply: g.reapply, force: force || fixes, rewrites: fixes, stat: g.stat, verify: g.verify, forkPoint: g.forkPoint, autostash: g.autostash, mail, options: o,
  };
}

function checkTrailer(repo: Repository, t: BStr): void {
  if (t === "") throw failure(repo, "empty --trailer argument", 128);
  const cfg = new TrailerConfig(repo.config, repo.ctx);
  if (t[0] === "=" || cfg.separators.includes(t[0]!)) throw failure(repo, `invalid trailer '${t}': missing key before separator`, 128);
}

function defaultBackend(name: BStr): "apply" | "merge" {
  if (name === "apply" || name === "merge") return name;
  throw fatal(`Unknown rebase backend: ${name}`);
}

function chooseBackend(g: Given, d: Defaults, patchOptions: boolean): "apply" | "merge" {
  const apply = g.backend === "apply";
  const merging: [boolean, string][] = [
    [g.empty !== null, "--empty"], [g.reapply !== null && !g.keepBase, g.reapply ? "--reapply-cherry-picks" : "--no-reapply-cherry-picks"],
    [g.execs.length > 0, "--exec"], [g.strategy !== null || g.strategyOptions.length > 0, "--strategy"], [g.root && g.onto === null, "--root without --onto"], [g.trailers.length > 0, "--trailer"],
  ];
  const first = merging.find(([on]) => on);
  if (apply && first) throw needsMerge(first[1]);
  const merge = g.backend === "merge" || !!first || (!apply && g.ignoreWhitespace);
  if (merge && patchOptions) throw clash();
  if (apply || patchOptions) {
    if (g.merges === null && d.merges) throw configured("rebaseMerges", "--no-rebase-merges");
    if (g.updateRefs === null && d.updateRefs) throw configured("updateRefs", "--no-update-refs");
    if (g.updateRefs) throw needsMerge("--update-refs");
    if (g.merges) throw needsMerge("--rebase-merges");
    if (g.autosquash) throw needsMerge("--autosquash");
  }
  const backend = apply || patchOptions ? "apply" : merge || g.updateRefs || g.merges || g.autosquash ? "merge" : defaultBackend(d.backend);
  if (backend === "apply" && g.reschedule) throw fatal("--reschedule-failed-exec requires --exec or --interactive");
  return backend;
}

function failure(repo: Repository, message: BStr, status = 1): ExitError {
  repo.ctx.error(message);
  return new ExitError(status);
}
