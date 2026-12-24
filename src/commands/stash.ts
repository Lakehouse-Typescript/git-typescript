import { Invocation } from "../cli/command.js";
import { runGit } from "../cli/nested.js";
import { isCompletionRequest, isUsageRequest, Options } from "../cli/options.js";
import { diffTrees, listTree } from "../diff/compare.js";
import { checkDiffConfig } from "../diff/config.js";
import { DiffOptions } from "../diff/options.js";
import { diffStatus } from "../diff/output.js";
import { prepareDiff, runDiff } from "../diff/run.js";
import type { Repository } from "../repository.js";
import { RevisionQuery } from "../revision/rev-list.js";
import { revisions } from "../revision/parse.js";
import { applyStash, type ApplyOutcome, type ApplyRequest } from "../stash/apply.js";
import { dropStash, findStash, openStash, refuse, requireListed, STASH, storeStash, type StashEntry } from "../stash/entry.js";
import { exportStashes, importStashes } from "../stash/exchange.js";
import { Saver, type SaveRequest } from "../stash/save.js";
import type { BStr } from "../util/bytes.js";
import { fatal, isStepError } from "../util/errors.js";
import { PathspecFile } from "../worktree/arguments.js";
import { PatchOptions } from "../worktree/patch-select.js";
import { Pathspec } from "../worktree/pathspec.js";
import { log } from "./log.js";

const LIST = "git stash list [<log-options>]";
const SHOW = "git stash show [-u | --include-untracked | --only-untracked] [<diff-options>] [<stash>]";
const DROP = "git stash drop [-q | --quiet] [<stash>]";
const POP = "git stash pop [--index] [-q | --quiet] [<stash>]";
const APPLY = "git stash apply [--index] [-q | --quiet] [--label-ours=<label>] [--label-theirs=<label>] [--label-base=<label>] [<stash>]";
const BRANCH = "git stash branch <branchname> [<stash>]";
const PUSH = `git stash [push] [-p | --patch] [-S | --staged] [-k | --[no-]keep-index] [-q | --quiet]
          [-u | --include-untracked] [-a | --all] [(-m | --message) <message>]
          [--pathspec-from-file=<file> [--pathspec-file-nul]]
          [--] [<pathspec>...]`;
const SAVE = `git stash save [-p | --patch] [-S | --staged] [-k | --[no-]keep-index] [-q | --quiet]
          [-u | --include-untracked] [-a | --all] [<message>]`;
const CLEAR = "git stash clear";
const CREATE = "git stash create [<message>]";
const STORE = "git stash store [(-m | --message) <message>] [-q | --quiet] <commit>";
const EXPORT = "git stash export (--print | --to-ref <ref>) [<stash>...]";
const IMPORT = "git stash import <commit>";
const ALL = [LIST, SHOW, DROP, POP, APPLY, BRANCH, PUSH, CLEAR, CREATE, STORE, EXPORT, IMPORT];

type Sub = (c: Invocation, args: BStr[]) => number | Promise<number>;
const SUBCOMMANDS: Record<string, Sub> = { apply, clear, drop, pop, branch, list, show, store, create, push, save, export: exportTo, import: importFrom };

export function stash(c: Invocation): number | Promise<number> {
  const [first, ...rest] = c.args;
  const p = new Options(c.ctx, ALL);
  for (const name of Object.keys(SUBCOMMANDS)) p.sub(name, () => {}, "", { hidden: name === "save" });
  if (isUsageRequest(c.args.slice(0, 1)) || isCompletionRequest(c.args)) p.parse(c.args);
  checkDiffConfig(c.repo.config, false);
  if (first === undefined || first.startsWith("-")) return push(c, c.args, true);
  const run = Object.hasOwn(SUBCOMMANDS, first) ? SUBCOMMANDS[first]! : null;
  if (!run) throw unknownWord(first);
  return run(c, rest);
}

const unknownWord = (word: BStr): Error => fatal(`subcommand wasn't specified; 'push' can't be assumed due to unexpected token '${word}'`, "INVALID_ARGUMENT");

// ---- saving

async function push(c: Invocation, args: BStr[], implied = false): Promise<number> {
  return save_(c, args, implied ? "implied" : "push");
}
async function save(c: Invocation, args: BStr[]): Promise<number> {
  return save_(c, args, "save");
}

async function save_(c: Invocation, args: BStr[], how: "push" | "implied" | "save"): Promise<number> {
  const { ctx } = c;
  let patch = false;
  let keep: boolean | null = null;
  const o: SaveRequest = {};
  const file = new PathspecFile();
  const select = new PatchOptions();
  const p = new Options(ctx, how === "implied" ? ALL : [how === "save" ? SAVE : PUSH])
    .bool("k,keep-index", "keep index", (v) => (keep = v))
    .bool("S,staged", "stash staged changes only", (v) => (o.staged = v))
    .bool("p,patch", "stash in patch mode", (v) => (patch = v));
  select.declareAdvance(p);
  select.declareContext(p);
  p.bool("q,quiet", "quiet mode", (v) => (o.quiet = v))
    .bool("u,include-untracked", "include untracked files in stash", (v) => (o.untracked = v ? "untracked" : "none"))
    .bool("a,all", "include ignore files", (v) => (o.untracked = v ? "all" : "none"))
    .str("m,message", "message", "stash message", (v) => (o.message = v));
  if (how !== "save") file.declare(p);
  let words = p.parse(args, { keepDashDash: true });
  if (how === "save") {
    if (words.length) o.message = words.join(" ");
    words = [];
  } else if (how === "implied") {
    if (words[0] !== "--" && words.length && !patch) throw unknownWord(words[0]!);
  }
  if (words[0] === "--") words = words.slice(1);
  const { repo } = c;
  if (file.file !== null && patch) throw fatal("options '--pathspec-from-file' and '--patch' cannot be used together");
  o.paths = file.args(ctx, words, repo);
  o.spec = Pathspec.parse(repo, o.paths);
  select.check(patch);
  const stray = o.untracked === "untracked" || o.untracked === "all";
  const status = how === "implied" ? 1 : 128;
  if (patch && stray) throw refuse(repo, "Can't use --patch and --include-untracked or --all at the same time", status);
  if (o.staged && stray) throw refuse(repo, "Can't use --staged and --include-untracked or --all at the same time", status);
  if (patch) {
    select.lines(repo);
    o.choose = select;
  }
  o.keepIndex = keep ?? patch;
  return new Saver(repo, o, status).push();
}

async function create(c: Invocation, args: BStr[]): Promise<number> {
  const s = await new Saver(c.repo, { message: args.join(" ") }).create();
  if (s) c.ctx.out(s.oid + "\n");
  return 0;
}

function store(c: Invocation, args: BStr[]): number {
  const { ctx } = c;
  let quiet = false;
  let message: BStr | null = null;
  const [name, ...more] = new Options(ctx, [STORE])
    .bool("q,quiet", "be quiet", (v) => (quiet = v))
    .str("m,message", "message", "stash message", (v) => (message = v))
    .parse(args, { keepUnknown: true });
  const { repo } = c;
  const complain = (text: BStr): number => {
    if (!quiet) ctx.err(text + "\n");
    return 128;
  };
  if (name === undefined || more.length) return complain('"git stash store" requires one <commit> argument');
  const oid = revisions(repo).find(name)?.oid;
  if (oid === undefined) return complain(`Cannot update refs/stash with ${name}`);
  if (!openStash(repo, oid)) throw fatal(`'${oid}' is not a stash-like commit`);
  storeStash(repo, oid, message ?? 'Created via "git stash store".');
  return 0;
}

function clear(c: Invocation, args: BStr[]): number {
  const words = new Options(c.ctx, [CLEAR]).parse(args);
  if (words.length) {
    c.ctx.error("git stash clear with arguments is unimplemented");
    return 128;
  }
  const tip = c.repo.refs.oid(STASH);
  if (tip !== null) c.repo.refs.delete(STASH, tip);
  return 0;
}

// ---- bringing back

async function apply(c: Invocation, args: BStr[]): Promise<number> {
  const labels: NonNullable<ApplyRequest["labels"]> = {};
  const { o, s } = parseApply(c, args, APPLY, (p) => {
    p.str("label-ours", "label", "label for the upstream side in conflict markers", (v) => (labels.ours = v));
    p.str("label-theirs", "label", "label for the stashed side in conflict markers", (v) => (labels.theirs = v));
    p.str("label-base", "label", "label for the base in diff3 conflict markers", (v) => (labels.base = v));
  });
  return exitStatus(await applyAndTell(c.repo, s, { ...o, labels }));
}

async function pop(c: Invocation, args: BStr[]): Promise<number> {
  const { o, s } = parseApply(c, args, POP);
  requireListed(c.repo, s);
  const r = await applyAndTell(c.repo, s, o);
  if (r === "applied") dropStash(c.repo, s, o.quiet);
  else c.ctx.out("The stash entry is kept in case you need it again.\n");
  return exitStatus(r);
}

function parseApply(c: Invocation, args: BStr[], usage: string, more: (p: Options) => void = () => undefined): { o: ApplyRequest; s: StashEntry } {
  const o: ApplyRequest = {};
  let index: boolean | null = null;
  const p = new Options(c.ctx, [usage])
    .bool("q,quiet", "be quiet, only report errors", (v) => (o.quiet = v))
    .bool("index", "attempt to recreate the index", (v) => (index = v));
  more(p);
  const words = p.parse(args);
  const { repo } = c;
  o.index = index ?? repo.config.bool("stash.index", false);
  return { o, s: findStash(repo, words) };
}

const exitStatus = (r: ApplyOutcome): number => ({ applied: 0, conflicts: 1, refused: 128 })[r];

/** Apply, then show the status as the user would see it. */
async function applyAndTell(repo: Repository, s: StashEntry, o: ApplyRequest): Promise<ApplyOutcome> {
  const r = applyStash(repo, s, o);
  if (!o.quiet && r.showStatus) await runGit(repo.ctx, ["status"], { stdout: "inherit" });
  return r.outcome;
}

async function branch(c: Invocation, args: BStr[]): Promise<number> {
  const { ctx } = c;
  const [name, ...words] = new Options(ctx, [BRANCH]).parse(args);
  if (name === undefined) {
    ctx.err("No branch name specified\n");
    return 128;
  }
  const { repo } = c;
  const s = findStash(repo, words);
  const status = await runGit(ctx, ["checkout", "-b", name, s.base], { stdout: "inherit" });
  if (status.status !== 0) return status.status;
  const r = await applyAndTell(repo, s, { index: true });
  if (r === "applied" && s.listed) dropStash(repo, s);
  return exitStatus(r);
}

function drop(c: Invocation, args: BStr[]): number {
  let quiet = false;
  const words = new Options(c.ctx, [DROP]).bool("q,quiet", "be quiet, only report errors", (v) => (quiet = v)).parse(args);
  const s = findStash(c.repo, words);
  requireListed(c.repo, s);
  dropStash(c.repo, s, quiet);
  return 0;
}

// ---- looking

function list(c: Invocation, args: BStr[]): number | Promise<number> {
  const rest = new Options(c.ctx, [LIST]).parse(args, { keepUnknown: true });
  const { repo } = c;
  if (repo.refs.oid(STASH) === null) return 0;
  return log(new Invocation(c.ctx, "log", ["--format=%gd: %gs", "-g", "--first-parent", ...rest, STASH, "--"], repo, () => c.page()));
}

function show(c: Invocation, args: BStr[]): number {
  let files: "tracked" | "both" | "untracked" | null = null;
  const p = new Options(c.ctx, [SHOW])
    .bool("u,include-untracked", "include untracked files in the stash", (v) => (files = v ? "both" : "tracked"))
    .flag("only-untracked", "only show untracked files in the stash", () => (files = "untracked"), { noNeg: true });
  const rest = p.parse(args, { keepUnknown: true, keepDashDash: true });
  const { repo } = c;
  const { config } = repo;
  const wanted = files ?? (config.bool("stash.showincludeuntracked", false) ? "both" : "tracked");
  const words = rest.filter((a) => !a.startsWith("-"));
  const options = rest.filter((a) => a.startsWith("-"));
  const d = new DiffOptions(repo);
  d.loadUiConfig(config);
  const s = findStash(repo, words);

  d.recursive = true;
  d.abbrev = -1;
  if (options.length) {
    new RevisionQuery(repo, {
      diff: d,
      unknown: () => {
        throw p.usageError();
      },
    }).parse(options.filter((a) => a !== "--"));
    if (d.formats.size === 0) d.formats.add("patch");
  } else {
    if (config.bool("stash.showstat", true)) d.formats.add("stat");
    if (config.bool("stash.showpatch", false)) d.formats.add("patch");
    if (d.formats.size === 0) return 0;
  }
  const cx = prepareDiff(repo, d, []);
  if (!d.exitCode) c.page();
  runDiff(changes(repo, s, wanted, d), d, cx);
  return diffStatus(d);
}

function changes(repo: Repository, s: StashEntry, files: "tracked" | "both" | "untracked", d: DiffOptions): ReturnType<typeof diffTrees> {
  if (files === "both" && s.untracked !== null) {
    const known = new Set<BStr>();
    listTree(repo, s.tree, (path) => known.add(path));
    listTree(repo, s.untracked, (path) => {
      if (!known.has(path)) return;
      repo.ctx.error(`worktree and untracked commit have duplicate entries: ${path}`);
      throw fatal("failed to unpack trees");
    });
  }
  const tracked = files === "untracked" ? [] : diffTrees(repo, s.baseTree, s.tree, d);
  const others = files === "tracked" || s.untracked === null ? [] : diffTrees(repo, null, s.untracked, d);
  if (!tracked.length || !others.length) return [...tracked, ...others];
  const path = (x: (typeof others)[number]): BStr => (x.two.mode ? x.two.path : x.one.path);
  return [...tracked, ...others].sort((a, b) => (path(a) < path(b) ? -1 : 1));
}

// ---- exchange

function exportTo(c: Invocation, args: BStr[]): number {
  const { ctx } = c;
  let print = false;
  let ref: BStr | null = null;
  const words = new Options(ctx, [EXPORT])
    .flag("print", "print the object ID instead of writing it to a ref", () => (print = true), { noNeg: true })
    .str("to-ref", "ref", "save the data to the given ref", (v) => (ref = v))
    .parse(args, { keepDashDash: true });
  const { repo } = c;
  if (print === (ref !== null)) {
    ctx.error("exactly one of --print and --to-ref is required");
    return 128;
  }
  const oid = exportStashes(repo, words);
  if (ref === null) {
    ctx.out(oid + "\n");
    return 0;
  }
  try {
    repo.refs.update(ref, oid);
  } catch (e) {
    if (isStepError(e)) throw fatal(`update_ref failed for ref '${ref}': ${e.message}`, e.code);
    throw e;
  }
  return 0;
}

function importFrom(c: Invocation, args: BStr[]): number {
  const p = new Options(c.ctx, [IMPORT]);
  const words = p.parse(args, { keepDashDash: true });
  if (words.length !== 1) throw p.usageFatal("a revision is required");
  importStashes(c.repo, words[0]!);
  return 0;
}
