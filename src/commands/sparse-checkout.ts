import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import type { Repository } from "../repository.js";
import { bin, type BStr } from "../util/bytes.js";
import { fatal, strerror } from "../util/errors.js";
import { quotePath, unquoteC } from "../util/quote.js";
import { cleanOutside, coneDirectory, coneText, isCone, isSparse, applyPatterns, readPatterns, storedPatterns, turnOffSparse, turnOnSparse, type SparseMode } from "../worktree/sparse-edit.js";
import { SparsePatterns } from "../worktree/sparse.js";

const MAIN = "git sparse-checkout (init | list | set | add | reapply | disable | check-rules | clean) [<options>]";

type Sub = (c: Invocation, args: BStr[]) => number;

export function sparseCheckout(c: Invocation): number {
  let run: Sub | null = null;
  const p = new Options(c.ctx, [MAIN]);
  const subs: Record<string, Sub> = { list, init, set, add, reapply, disable, "check-rules": checkRules, clean };
  for (const [name, f] of Object.entries(subs)) p.sub(name, () => (run = f));
  const rest = p.parse(c.args);
  return run!(c, rest);
}

/** The repository, when it has a work tree that is sparse. */
function sparseRepo(c: Invocation, otherwise: string): Repository {
  const { repo } = c;
  repo.requireWorkTree();
  if (!isSparse(repo)) throw fatal(otherwise);
  return repo;
}

function modeOptions(p: Options, mode: SparseMode): Options {
  return p
    .bool("cone", "initialize the sparse-checkout in cone mode", (v) => (mode.cone = v))
    .bool("sparse-index", "toggle the use of a sparse index", (v) => (mode.sparseIndex = v));
}

const list: Sub = (c, args) => {
  const repo = sparseRepo(c, "this worktree is not sparse");
  new Options(c.ctx, ["git sparse-checkout list"]).parse(args);
  const text = storedPatterns(repo);
  if (text === null) {
    c.ctx.warning("this worktree is not sparse (sparse-checkout file may not exist)");
    return 0;
  }
  const patterns = readPatterns(repo, text, isCone(repo));
  if (patterns.cone) for (const dir of [...patterns.recursive].sort()) c.ctx.out(quotePath(dir) + "\n");
  else for (const p of patterns.patterns) c.ctx.out(p.original + "\n");
  return 0;
};

const init: Sub = (c, args) => {
  const { repo } = c;
  repo.requireWorkTree();
  const mode: SparseMode = {};
  modeOptions(new Options(c.ctx, ["git sparse-checkout init [--cone] [--[no-]sparse-index]"]), mode).parse(args);
  const cone = turnOnSparse(repo, mode);
  const old = storedPatterns(repo);
  const text = old ?? coneText(SparsePatterns.ofDirectories(repo, []));
  applyPatterns(repo, readPatterns(repo, text, cone), old === null ? text : null);
  return 0;
};

const set: Sub = (c, args) => {
  const { repo } = c;
  repo.requireWorkTree();
  const mode: SparseMode = {};
  const from = { checks: true, stdin: false };
  const p = modeOptions(new Options(c.ctx, ["git sparse-checkout set [--[no-]cone] [--[no-]sparse-index] [--skip-checks] (--stdin | <patterns>)"]), mode);
  const rest = sourceOptions(p, from, true).parse(args);
  const cone = turnOnSparse(repo, mode);
  const given = readArguments(c, rest, from, cone);
  if (cone || (!from.stdin && !given.length)) applyCone(repo, given);
  else applyList(repo, given);
  return 0;
};

const add: Sub = (c, args) => {
  const repo = sparseRepo(c, "no sparse-checkout to add to");
  const from = { checks: true, stdin: false };
  const rest = sourceOptions(new Options(c.ctx, ["git sparse-checkout add [--skip-checks] (--stdin | <patterns>)"]), from).parse(args);
  const given = readArguments(c, rest, from, isCone(repo));
  const old = storedPatterns(repo);
  if (old === null) throw fatal("unable to load existing sparse-checkout patterns");
  const before = readPatterns(repo, old, isCone(repo));
  if (!isCone(repo)) applyList(repo, [...before.patterns.map((x) => x.original), ...given]);
  else if (before.cone) applyCone(repo, [...before.recursive, ...given]);
  else throw fatal("existing sparse-checkout patterns do not use cone mode");
  return 0;
};

function applyCone(repo: Repository, dirs: readonly BStr[]): void {
  const cone = SparsePatterns.ofDirectories(repo, dirs);
  applyPatterns(repo, cone, coneText(cone));
}
function applyList(repo: Repository, patterns: readonly BStr[]): void {
  const text = patterns.map((l) => l + "\n").join("");
  applyPatterns(repo, readPatterns(repo, text, false), text);
}

interface Source {
  checks: boolean;
  stdin: boolean;
}
function sourceOptions(p: Options, from: Source, noNeg = false): Options {
  return p
    .flag("skip-checks", "skip some sanity checks on the given paths that might give false positives", () => (from.checks = false))
    .bool("stdin", "read patterns from standard in", (v) => (from.stdin = v), { noNeg });
}

/** Directories for a cone, otherwise patterns; from the command line or standard input. */
function readArguments(c: Invocation, args: readonly BStr[], from: Source, cone: boolean): BStr[] {
  const { repo, ctx } = c;
  if (from.stdin) {
    const lines = bin(ctx.stdin.readAll()).split("\n");
    if (lines[lines.length - 1] === "") lines.pop();
    if (!cone) return lines;
    return lines.map((line) => coneDirectory(repo, unquoteLine(line), ""));
  }
  if (!cone) {
    if (repo.prefix !== "" && args.length) throw fatal("please run from the toplevel directory in non-cone mode");
    if (from.checks) for (const a of args) checkPattern(c, a);
    return [...args];
  }
  if (from.checks && repo.prefix === "" && args.some((a) => a.startsWith("/"))) throw fatal(`${PATTERN} (no leading slash)`);
  const dirs = args.map((a) => coneDirectory(repo, a, repo.prefix));
  if (from.checks) for (const d of dirs) checkDirectory(repo, d);
  return dirs;
}

function unquoteLine(line: BStr): BStr {
  if (!line.startsWith('"')) return line;
  const q = unquoteC(line);
  if (!q) throw fatal(`unable to unquote C-style string '${line}'`);
  return q.value;
}

const PATTERN = "specify directories rather than patterns";
function checkDirectory(repo: Repository, dir: BStr): void {
  if (dir.startsWith("!")) throw fatal(`${PATTERN}.  If your directory starts with a '!', pass --skip-checks`);
  if (/[*?[\]]/.test(dir)) throw fatal(`${PATTERN}.  If your directory really has any of '*?[]\\' in it, pass --skip-checks`);
  if (dir !== "" && repo.readIndex().get(dir)) throw fatal(`'${dir}' is not a directory; to treat it as a directory anyway, rerun with --skip-checks`);
}

function checkPattern(c: Invocation, pattern: BStr): void {
  if (!c.repo.readIndex().get(pattern)) return;
  c.ctx.warning(`pass a leading slash before paths such as '${pattern}' if you want a single file (see NON-CONE PROBLEMS in the git-sparse-checkout manual).`);
}

const reapply: Sub = (c, args) => {
  const repo = sparseRepo(c, "must be in a sparse-checkout to reapply sparsity patterns");
  const mode: SparseMode = {};
  modeOptions(new Options(c.ctx, ["git sparse-checkout reapply [--[no-]cone] [--[no-]sparse-index]"]), mode).parse(args);
  const cone = turnOnSparse(repo, mode);
  applyPatterns(repo, readPatterns(repo, storedPatterns(repo) ?? "", cone));
  return 0;
};

const disable: Sub = (c, args) => {
  new Options(c.ctx, ["git sparse-checkout disable"]).parse(args);
  c.repo.requireWorkTree();
  // All files are about to come back, which is no reason for a hint.
  c.repo.sparseHintGiven = true;
  turnOffSparse(c.repo);
  return 0;
};

const clean: Sub = (c, args) => {
  const { ctx } = c;
  const repo = sparseRepo(c, "must be in a sparse-checkout to clean directories");
  if (!isCone(repo)) throw fatal("must be in a cone-mode sparse-checkout to clean directories");
  const o = { dryRun: false, force: false, verbose: false };
  new Options(ctx, ["git sparse-checkout clean [-n|--dry-run]"])
    .bool("n,dry-run", "dry run", (v) => (o.dryRun = v))
    .bool("f,force", "force", (v) => (o.force = v))
    .bool("v,verbose", "report each affected file, not just directories", (v) => (o.verbose = v))
    .parse(args);
  if (!o.force && !o.dryRun && repo.config.bool("clean.requireforce", true)) {
    throw fatal("for safety, refusing to clean without one of --force or --dry-run");
  }
  const word = o.dryRun ? "Would remove" : "Removing";
  const patterns = readPatterns(repo, storedPatterns(repo) ?? "", true);
  const ix = repo.readIndex();
  if (ix.unmerged()) throw fatal("failed to convert index to a sparse index; resolve merge conflicts and try again");
  cleanOutside(repo, ix, patterns, { dryRun: o.dryRun, files: o.verbose, each: (path) => ctx.out(`${word} ${path}\n`) });
  return 0;
};

const checkRules: Sub = (c, args) => {
  const { ctx } = c;
  let zero = false;
  let cone: boolean | null = null;
  let file: BStr | null = null;
  new Options(ctx, ["git sparse-checkout check-rules [-z] [--skip-checks][--[no-]cone] [--rules-file <file>]"])
    .flag("z", "terminate input and output files by a NUL character", () => (zero = true))
    .bool("cone", "when used with --rules-file interpret patterns as cone mode patterns", (v) => (cone = v))
    .str("rules-file", "file", "use patterns in <file> instead of the current ones.", (v) => (file = v))
    .parse(args);
  const rules = file === null ? storedRules(c.repo) : rulesFrom(c, file, cone ?? true);
  const end = zero ? "\0" : "\n";
  for (const line of ctx.stdin.records(zero)) {
    const path = zero ? line : unquoteLine(line);
    if (rules.includes(path)) ctx.out((zero ? path : quotePath(path)) + end);
  }
  return 0;
};

function storedRules(repo: Repository): SparsePatterns {
  const text = storedPatterns(repo);
  if (text === null) throw fatal("unable to load existing sparse-checkout patterns");
  return readPatterns(repo, text, isCone(repo));
}
function rulesFrom(c: Invocation, file: BStr, cone: boolean): SparsePatterns {
  const { repo, ctx } = c;
  let text: BStr;
  try {
    text = bin(ctx.fs.readFile(ctx.abs(file)));
  } catch (e) {
    throw fatal(`could not open '${file}' for reading: ${strerror(e)}`);
  }
  if (!cone) return readPatterns(repo, text, false);
  const dirs = text.split("\n").map((l) => coneDirectory(repo, unquoteLine(l), ""));
  return SparsePatterns.ofDirectories(repo, dirs);
}
