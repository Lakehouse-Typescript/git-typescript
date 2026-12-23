import type { Invocation } from "../cli/command.js";
import { namedFile } from "../cli/filename.js";
import { isUsageRequest, Options } from "../cli/options.js";
import { warnAutoComment } from "../commit/comment.js";
import { CommitRequest, Committer } from "../commit/committer.js";
import { cleanupMode } from "../commit/message.js";
import { Staging, type StagingMode } from "../commit/staging.js";
import type { Oid } from "../objects/hash.js";
import { revisions } from "../revision/parse.js";
import type { BStr } from "../util/bytes.js";
import { fatal, type GitError } from "../util/errors.js";
import { readPathspecFile } from "../worktree/pathspec-file.js";
import { Pathspec } from "../worktree/pathspec.js";
import { StatusSettings } from "../worktree/status-settings.js";
import { commitReason } from "../worktree/status.js";

const USAGE = [
  `git commit [-a | --interactive | --patch] [-s] [-v] [-u[<mode>]] [--amend]
           [--dry-run] [(-c | -C | --squash) <commit> | --fixup [(amend|reword):]<commit>]
           [-F <file> | -m <msg>] [--reset-author] [--allow-empty]
           [--allow-empty-message] [--no-verify] [-e] [--author=<author>]
           [--date=<date>] [--cleanup=<mode>] [--[no-]status]
           [-i | -o] [--pathspec-from-file=<file> [--pathspec-file-nul]]
           [(--trailer <token>[(=|:)<value>])...] [-S[<keyid>]]
           [--] [<pathspec>...]`,
];

function declare(p: Options, r: CommitRequest, s: StatusSettings): void {
  const line = (text: BStr): BStr => (text === "" || text.endsWith("\n") ? text : text + "\n");
  p.bool("q,quiet", "suppress summary after successful commit", (v) => (r.quiet = v));
  p.count("v,verbose", "show diff in commit message template", () => s.verbose, (n) => (s.verbose = n));
  p.group("Commit message options");
  p.str("F,file", "file", "read message from file", (v) => (r.file = namedFile(s.repo.ctx, s.repo, v ?? "")));
  p.str("author", "author", "override author for commit", (v) => (r.author = v));
  p.str("date", "date", "override date for commit", (v) => (r.date = v));
  p.str("m,message", "message", "commit message", (v) => (r.message = v === null ? null : line((r.message ? r.message + "\n" : "") + v)));
  p.str("c,reedit-message", "commit", "reuse and edit message from specified commit", (v) => (r.reedit = v));
  p.str("C,reuse-message", "commit", "reuse message from specified commit", (v) => (r.reuse = v));
  p.str("fixup", "commit", "use autosquash formatted message to fixup or amend/reword specified commit", (v) => (r.fixup = v), { hint: "[(amend|reword):]commit" });
  p.str("squash", "commit", "use autosquash formatted message to squash specified commit", (v) => (r.squash = v));
  p.bool("reset-author", "the commit is authored by me now (used with -C/-c/--amend)", (v) => (r.resetAuthor = v));
  p.str("trailer", "trailer", "add custom trailer(s)", (v) => (v === null ? (r.trailers = []) : r.trailers.push(v)));
  p.bool("s,signoff", "add a Signed-off-by trailer", (v) => (r.signOff = v));
  p.str("t,template", "file", "use specified template file", (v) => (r.template = v ?? ""));
  p.bool("e,edit", "force edit of commit", (v) => (r.edit = v));
  p.str("cleanup", "mode", "how to strip spaces and #comments from message", (v) => (r.cleanup = v));
  p.bool("status", "include status in commit message template", (v) => (r.includeStatus = v));
  p.opt("S,gpg-sign", "key-id", "GPG sign commit", (v, off) => (r.sign = off ? false : (v ?? "")));
  p.group("Commit contents options");
  p.bool("a,all", "commit all changed files", (v) => (r.all = v));
  p.bool("i,include", "add specified files to index for commit", (v) => (r.include = v));
  p.bool("interactive", "interactively add files", (v) => (r.interactive = v));
  p.bool("p,patch", "interactively add changes", (v) => (r.patch = v));
  p.int("U,unified", "n", "generate diffs with <n> lines context", (v) => (r.context = v), { noNeg: true });
  p.int("inter-hunk-context", "n", "show context between diff hunks up to the specified number of lines", (v) => (r.interHunk = v), { noNeg: true });
  p.bool("o,only", "commit only specified files", (v) => (r.only = v));
  p.bool("n,no-verify", "bypass pre-commit and commit-msg hooks", (v) => (r.verify = !v));
  p.bool("dry-run", "show what would be committed", (v) => (r.dryRun = v));
  p.bool("short", "show status concisely", (v) => s.setFormat("short", v));
  p.bool("branch", "show branch information", (v) => (s.branch = v));
  p.bool("ahead-behind", "compute full ahead/behind values", (v) => (s.aheadBehind = v));
  p.bool("porcelain", "machine-readable output", (v) => s.setFormat("porcelain", v));
  p.bool("long", "show status in long format (default)", (v) => s.setFormat("long", v));
  p.bool("z,null", "terminate entries with NUL", (v) => (s.nul = v));
  p.bool("amend", "amend previous commit", (v) => (r.amend = v));
  p.bool("no-post-rewrite", "bypass post-rewrite hook", (v) => (r.postRewrite = !v));
  s.addUntracked(p);
  p.str("pathspec-from-file", "file", "read pathspec from file", (v) => (r.pathspecFile = v));
  p.bool("pathspec-file-nul", "with --pathspec-from-file, pathspec elements are separated with NUL character", (v) => (r.pathspecNul = v));
  // These help scripts more than people.
  p.bool("allow-empty", "ok to record an empty change", (v) => (r.allowEmpty = v), { hidden: true });
  p.bool("allow-empty-message", "ok to record a change with an empty message", (v) => (r.allowEmptyMessage = v), { hidden: true });
}

const clash = (a: string, b: string): GitError => fatal(`options '${a}' and '${b}' cannot be used together`);

/** Complain when more than one of these was given. */
function exclusive(...given: [boolean, string][]): void {
  const on = given.filter(([v]) => v).map(([, name]) => name);
  if (on.length === 2) throw clash(on[0]!, on[1]!);
  if (on.length > 2) throw fatal(`options ${on.map((n) => `'${n}'`).join(", ")} cannot be used together`);
}

export async function commit(c: Invocation): Promise<number> {
  const { repo, ctx } = c;
  const { config } = repo;
  const r = new CommitRequest();
  const s = new StatusSettings(repo);
  let verbose: number | boolean | null = null;
  s.verbose = -1;
  if (!isUsageRequest(c.args)) {
    s.load();
    verbose = config.boolOrInt("commit.verbose");
    r.includeStatus = config.bool("commit.status", true);
  }
  const p = new Options(ctx, USAGE);
  declare(p, r, s);
  const paths = p.parse(c.args);
  if (s.verbose < 0) s.verbose = verbose === true ? 1 : verbose === false || verbose === null ? 0 : Math.max(verbose, 0);

  const head = repo.head();
  const whence = commitReason(repo);
  const what = whence === "merge" ? "merge" : whence === "rebase" ? "rebase" : "cherry-pick";
  if (r.amend) {
    if (head === null) throw fatal("You have nothing to amend.");
    if (whence !== "commit") throw fatal(`You are in the middle of a ${what} -- cannot amend.`);
  }
  if (r.author !== null && r.resetAuthor) throw clash("--reset-author", "--author");
  if (r.fixup !== null) {
    exclusive([r.squash !== null, "--squash"], [r.fixup !== null, "--fixup"]);
    const m = /^([a-zA-Z]+):/.exec(r.fixup);
    if (m) {
      if (m[1] !== "amend" && m[1] !== "reword") throw fatal(`unknown option: --fixup=${r.fixup}`);
      if (r.message !== null) throw clash("-m", `--fixup:${m[1]}`);
      r.fixupKind = m[1];
      r.fixup = r.fixup.slice(m[0].length);
    }
  }
  const rewords = r.fixup !== null && r.fixupKind !== "fixup";
  exclusive([r.reuse !== null, "-C"], [r.reedit !== null, "-c"], [r.file !== null, "-F"], [r.fixup !== null, "--fixup"]);
  exclusive([r.message !== null, "-m"], [r.reuse !== null, "-C"], [r.reedit !== null, "-c"], [r.file !== null, "-F"]);
  if (r.file?.path === "") r.file = null;
  // Reusing or amending keeps the author; the other forms only take the words.
  let reuse = r.reuse ?? r.reedit;
  let editor = r.message === null && r.file === null && r.reuse === null && (r.fixup === null || rewords);
  if (r.amend && reuse === null && r.fixup === null) reuse = "HEAD";
  if (whence !== "cherry-pick" && whence !== "rebase" && reuse === null && r.resetAuthor && !r.amend) throw fatal("--reset-author can be used only with -C, -c or --amend.");
  if (r.edit !== null) editor = r.edit;
  const find = (rev: BStr): Oid => {
    const oid = revisions(repo).tryCommit(rev);
    if (oid === null) throw fatal(`could not lookup commit '${rev}'`);
    return oid;
  };
  const reused = reuse === null ? null : { oid: find(reuse), shown: reuse };
  const fixup = r.fixup === null ? null : { kind: r.fixupKind, oid: find(r.fixup) };
  const squash = r.squash === null ? null : find(r.squash);

  if (r.patch) r.interactive = true;
  if (rewords) r.allowEmpty = true;
  if (r.fixup !== null && r.fixupKind === "reword") {
    if (r.all || r.include || r.only || r.interactive) throw fatal("reword option of '--fixup' and '--patch/--interactive/--all/--include/--only' cannot be used together");
    if (paths.length) throw fatal(`reword option of '--fixup' and path '${paths[0]}' cannot be used together`);
    r.only = true;
  }
  if (!r.interactive) {
    if (r.context !== null) throw fatal("the option '--unified' requires '--interactive/--patch'");
    if (r.interHunk !== null) throw fatal("the option '--inter-hunk-context' requires '--interactive/--patch'");
  }
  exclusive([r.include, "-i/--include"], [r.only, "-o/--only"], [r.all, "-a/--all"], [r.interactive, "--interactive/-p/--patch"]);
  const cleanup = cleanupMode(r.cleanup ?? config.get("commit.cleanup"), editor);
  let args = paths;
  if (r.pathspecFile !== null) {
    if (r.interactive) throw clash("--pathspec-from-file", "--interactive/--patch");
    if (r.all) throw clash("--pathspec-from-file", "-a");
    if (paths.length) throw fatal("'--pathspec-from-file' and pathspec arguments cannot be used together");
    args = readPathspecFile(repo, r.pathspecFile, r.pathspecNul);
  } else if (r.pathspecNul) throw fatal("the option '--pathspec-file-nul' requires '--pathspec-from-file'");
  const pathspec = Pathspec.parse(repo, args, { preferFull: true });
  if (r.all && paths.length) throw fatal(`paths '${paths[0]} ...' with -a does not make sense`);
  if (args.length === 0 && (r.include || (r.only && !r.amend && !r.allowEmpty))) throw fatal("No paths with --include/--only does not make sense.");

  if (s.format !== null || s.nul) r.dryRun = true;
  const format = s.resolveFormat("long");
  warnAutoComment(repo);

  const mode: StagingMode = r.interactive ? "interactive" : r.all || (r.include && args.length > 0) ? "tracked" : args.length > 0 || r.only ? "only" : "index";
  if (mode === "only" && whence !== "commit") throw fatal(`cannot do a partial commit during a ${what}.`);
  const maker = new Committer(repo, r, s, { sameSquash: r.squash !== null && r.squash === reuse, head, whence, reused, fixup, squash, cleanup, editor, rewords });
  const staging = await Staging.prepare(c, mode, pathspec, {
    dryRun: r.dryRun,
    interactive: [
      r.patch ? "--patch" : "--interactive",
      ...(r.context !== null ? [`--unified=${r.context}`] : []),
      ...(r.interHunk !== null ? [`--inter-hunk-context=${r.interHunk}`] : []),
      "--", ...paths,
    ],
  });
  try {
    if (r.dryRun) return maker.dryRun(staging, format === "short" || format === "porcelain" ? format : "long");
    return await maker.run(staging);
  } finally {
    staging.abandon();
  }
}

