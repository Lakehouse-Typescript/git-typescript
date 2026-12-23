import type { Invocation } from "../cli/command.js";
import { isUsageRequest, Options } from "../cli/options.js";
import { runGit } from "../cli/nested.js";
import { clearOperationState } from "../commit/create.js";
import { warnAutoComment } from "../commit/comment.js";
import { cleanupMode } from "../commit/message.js";
import { parseBool } from "../config/config.js";
import { checkSummaryConfig } from "../diff/config.js";
import { refuseUnfinished, refuseUnmerged } from "../commit/unfinished.js";
import { mergeAutostash } from "../merge/autostash.js";
import { fetchedSources, mergeSource, notMergeable, upstreamNames, type MergeSource } from "../merge/heads.js";
import { Merge, MergeRequest } from "../merge/merge.js";
import { isStrategy, unknownStrategy } from "../merge/custom.js";
import { leaveConflicts } from "../merge/rerere.js";
import type { Repository } from "../repository.js";
import { DEFAULT_LOG_ENTRIES, logEntries } from "../revision/merge-message.js";
import { bin, type BStr } from "../util/bytes.js";
import { ExitError, fatal } from "../util/errors.js";
import { exists } from "../util/fsutil.js";
import { splitCommand } from "../util/quote.js";

const USAGE = ["git merge [<options>] [<commit>...]", "git merge --abort", "git merge --continue"];

/** What only the command line needs to know. */
interface Extra {
  cleanup: BStr | null;
  edit: boolean | null;
  commit: boolean | null;
  abort: boolean;
  quit: boolean;
  resume: boolean;
}

function declare(c: Invocation, r: MergeRequest, x: Extra): Options {
  const { ctx } = c;
  const p = new Options(ctx, USAGE);
  const stat = (v: boolean): void => void (r.stat = v ? "full" : null);
  p.flag("n", "do not show a diffstat at the end of the merge", () => stat(false));
  p.bool("stat", "show a diffstat at the end of the merge", stat);
  p.bool("summary", "(synonym to --stat)", stat);
  p.bool("compact-summary", "show a compact-summary at the end of the merge", (v) => (r.stat = v ? "compact" : null));
  p.opt("log", "n", "add (at most <n>) entries from shortlog to merge commit message", (v, off, how) => (r.log = off ? 0 : v === null ? DEFAULT_LOG_ENTRIES : p.number(v, how)));
  p.bool("squash", "create a single commit instead of doing a merge", (v) => (r.squash = v));
  p.bool("commit", "perform a commit if the merge succeeds (default)", (v) => (x.commit = v));
  p.bool("e,edit", "edit message before committing", (v) => (x.edit = v));
  p.str("cleanup", "mode", "how to strip spaces and #comments from message", (v) => (x.cleanup = v), { hint: "<mode>" });
  p.bool("ff", "allow fast-forward (default)", (v) => (r.fastForward = v ? "allow" : "never"));
  p.flag("ff-only", "abort if fast-forward is not possible", () => (r.fastForward = "only"));
  p.bool("rerere-autoupdate", "update the index with reused conflict resolution if possible", (v) => (r.rerereAutoupdate = v));
  p.bool("verify-signatures", "verify that the named commit has a valid GPG signature", (v) => (r.verifySignatures = v));
  p.str("s,strategy", "strategy", "merge strategy to use", (v) => {
    if (v === null) return;
    if (!isStrategy(c.ctx, v)) throw unknownStrategy(c.ctx, v);
    r.strategies.push(v);
  });
  p.str("X,strategy-option", "option=value", "option for selected merge strategy", (v) => (v === null ? (r.strategyOptions = []) : r.strategyOptions.push(v)));
  p.str("m,message", "message", "merge commit message (for a non-fast-forward merge)", (v) => {
    if (v !== null) r.message = r.message ? `${r.message}\n\n${v}` : v;
    else if (r.message !== null) r.message = "";
  });
  p.str("F,file", "path", "read message from file", (v) => (r.message = readMessage(c, r.message, v ?? "")), { noNeg: true, complete: "bare" });
  p.str("into-name", "name", "use <name> instead of the real target", (v) => (r.into = v));
  p.verbosity(() => r.verbosity, (n) => (r.verbosity = n));
  p.bool("abort", "abort the current in-progress merge", (v) => (x.abort = v));
  p.bool("quit", "--abort but leave index and working tree alone", (v) => (x.quit = v));
  p.bool("continue", "continue the current in-progress merge", (v) => (x.resume = v));
  p.bool("allow-unrelated-histories", "allow merging unrelated histories", (v) => (r.unrelated = v));
  p.bool("progress", "force progress reporting", () => {});
  p.opt("S,gpg-sign", "key-id", "GPG sign commit", (v, off) => (r.sign = off ? false : (v ?? "")));
  p.bool("autostash", "automatically stash/stash pop before and after", (v) => (r.autostash = v));
  p.bool("overwrite-ignore", "update ignored files (default)", (v) => (r.overwriteIgnored = v));
  p.bool("signoff", "add a Signed-off-by trailer", (v) => (r.signOff = v));
  p.bool("no-verify", "bypass pre-merge-commit and commit-msg hooks", (v) => (r.verify = !v));
  return p;
}

/** Text of -F below what is there already. */
function readMessage({ ctx, repo }: Invocation, before: BStr | null, name: BStr): BStr {
  let text: BStr;
  if (name === "-") text = bin(ctx.stdin.readAll());
  else {
    try {
      text = bin(ctx.fs.readFile(ctx.abs(name)));
    } catch {
      ctx.error(`could not read file '${repo.prefix}${name}'`);
      throw new ExitError(129);
    }
  }
  return before ? `${before}\n${text}` : text;
}

function configure(repo: Repository, r: MergeRequest): void {
  const { config } = repo;
  for (const e of config.entries) {
    if (e.key !== "merge.stat" && e.key !== "merge.diffstat") continue;
    const v = e.value?.toLowerCase() ?? "true";
    r.stat = v === "compact" ? "compact" : ["false", "no", "off", "0", ""].includes(v) ? null : "full";
  }
  const ff = config.entry("merge.ff");
  if (ff) {
    const v = ff.value?.toLowerCase() ?? "true";
    r.fastForward = v === "only" ? "only" : ["false", "no", "off", "0", ""].includes(v) ? "never" : "allow";
  }
  r.verifySignatures = config.bool("merge.verifysignatures", false);
  r.autostash = config.bool("merge.autostash", false);
  r.log = logEntries(repo);
}

export async function merge(c: Invocation): Promise<number> {
  const { repo } = c;
  const { config } = repo;
  const r = new MergeRequest();
  const x: Extra = { cleanup: null, edit: null, commit: null, abort: false, quit: false, resume: false };
  const p = declare(c, r, x);
  if (!isUsageRequest(c.args)) {
    checkSummaryConfig(config);
    config.bool("commit.gpgsign");
    configure(repo, r);
    warnAutoComment(repo);
    x.cleanup = config.get("commit.cleanup");
    const ref = repo.headRef();
    const key = `branch.${ref?.startsWith("refs/heads/") ? ref.slice(11) : ""}.mergeoptions`;
    const own = ref === null ? null : config.get(key);
    if (own !== null) {
      const words = splitCommand(own);
      if (words === null) throw fatal(`Bad ${key} string: ${/\\$/.test(own) ? "cmdline ends with \\" : "unclosed quote"}`);
      p.parse(words);
    }
  }
  let names = p.parse(c.args);
  const mode = x.abort ? "abort" : x.quit ? "quit" : x.resume ? "continue" : null;
  if (mode !== null) {
    if (c.args.length !== 1) throw p.usageFatal(`--${mode} expects no arguments`);
    return resume(c, mode);
  }
  if (repo.readIndex().unmerged()) throw refuseUnmerged(repo, "Merging");
  refuseUnfinished(repo);

  if (r.squash) {
    if (r.fastForward === "never") throw fatal("options '--squash' and '--no-ff.' cannot be used together");
    if (x.commit === true) throw fatal("options '--squash' and '--commit.' cannot be used together");
  }
  r.commit = x.commit ?? !r.squash;
  if (names.length === 0) {
    if (!config.bool("merge.defaulttoupstream", true)) throw fatal("No commit specified and merge.defaultToUpstream not set.");
    names = upstreamNames(repo);
  } else if (names.length === 1 && names[0] === "-") names = ["@{-1}"];

  r.edit = x.edit ?? editsByDefault(c, r);
  r.cleanup = cleanupMode(x.cleanup, r.edit);
  r.scissors = x.cleanup === "scissors";

  const head = repo.head();
  if (head === null && r.squash) throw fatal("Squash commit into empty head not supported yet");
  if (head === null && r.fastForward === "never") throw fatal("Non-fast-forward commit does not make sense into an empty head");
  const sources = names.length === 1 && names[0] === "FETCH_HEAD" ? fetchedSources(repo) : names.map((n) => find(repo, n));
  const run = new Merge(repo, r, sources);
  return head === null ? run.start() : run.run(head);
}

function find(repo: Repository, name: BStr): MergeSource {
  const s = mergeSource(repo, name);
  if (s) return s;
  throw notMergeable(repo, "merge", name);
}

/** People at a terminal get to see the message, unless they wrote it themselves. */
function editsByDefault({ ctx }: Invocation, r: MergeRequest): boolean {
  if (r.message !== null) return false;
  const auto = ctx.env["GIT_MERGE_AUTOEDIT"];
  if (auto !== undefined) {
    const v = parseBool(auto);
    if (v === null) throw fatal(`Bad value '${auto}' in environment 'GIT_MERGE_AUTOEDIT'`);
    return v;
  }
  return ctx.stdin.isTTY && ctx.stdout.isTTY;
}

async function resume(c: Invocation, mode: "abort" | "quit" | "continue"): Promise<number> {
  const { ctx, repo } = c;
  const merging = exists(ctx.fs, repo.gitPath("MERGE_HEAD"));
  const cwd = ctx.cwd;
  if (mode === "quit") {
    if (!merging) return 0;
    leaveConflicts(repo);
    clearOperationState(repo);
    await mergeAutostash.finish(repo, { keep: true });
    return 0;
  }
  if (!merging) throw fatal(mode === "abort" ? "There is no merge to abort (MERGE_HEAD missing)." : "There is no merge in progress (MERGE_HEAD missing).");
  if (mode === "continue") return (await runGit(ctx, ["commit"], { stdin: "inherit", stdout: "inherit", cwd })).status;
  const stash = mergeAutostash.take(repo);
  const { status } = await runGit(ctx, ["reset", "--merge"], { stdout: "inherit", cwd });
  if (stash !== null && status !== 0) mergeAutostash.keep(repo, stash);
  else if (stash !== null) await mergeAutostash.apply(repo, stash, { tidy: false });
  return status;
}
