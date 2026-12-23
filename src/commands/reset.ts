import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { refuseBoth, requirePath } from "../revision/arguments.js";
import { revisions } from "../revision/parse.js";
import { RecurseOption } from "../submodule/recurse-option.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { exists } from "../util/fsutil.js";
import { originOf } from "../worktree/origin.js";
import { PathspecFile } from "../worktree/arguments.js";
import { PatchOptions, selectPatches } from "../worktree/patch-select.js";
import { Pathspec } from "../worktree/pathspec.js";
import { moveHead, resetEntries, resetFiles, type ResetMode } from "../worktree/reset.js";
import { reportRefresh } from "../worktree/stage.js";
import { commitLine } from "../worktree/switch.js";
import { WorkTree } from "../worktree/worktree.js";

export async function reset(c: Invocation): Promise<number> {
  const { ctx } = c;
  let quiet = false;
  let refresh = true;
  let mode: ResetMode | null = null;
  let patch = false;
  let noteMissing = false;
  const recurse = new RecurseOption();
  const hunks = new PatchOptions();
  const from = new PathspecFile();
  const o = new Options(ctx, [
    "git reset [--mixed | --soft | --hard | --merge | --keep] [-q] [<commit>]",
    "git reset [-q] [<tree-ish>] [--] <pathspec>...",
    "git reset [-q] [--pathspec-from-file [--pathspec-file-nul]] [<tree-ish>]",
    "git reset --patch [<tree-ish>] [--] [<pathspec>...]",
  ])
    .bool("q,quiet", "be quiet, only report errors", (v) => (quiet = v))
    .bool("no-refresh", "skip refreshing the index after reset", (v) => (refresh = !v))
    .flag("mixed", "reset HEAD and index", () => (mode = "mixed"))
    .flag("soft", "reset only HEAD", () => (mode = "soft"))
    .flag("hard", "reset HEAD, index and working tree", () => (mode = "hard"))
    .flag("merge", "reset HEAD, index and working tree", () => (mode = "merge"))
    .flag("keep", "reset HEAD but keep local changes", () => (mode = "keep"));
  recurse.declare(o, "reset").bool("p,patch", "select hunks interactively", (v) => (patch = v));
  hunks.declareAdvance(o);
  hunks.declareContext(o);
  o.bool("N,intent-to-add", "record only the fact that removed paths will be added later", (v) => (noteMissing = v));
  from.declare(o);
  const words = o.parse(c.args, { keepDashDash: true });
  const { repo } = c;
  const { rev, paths: given, byPath } = splitArguments(repo, words);
  if (from.file !== null) o.exclusive([true, "--pathspec-from-file"], [patch, "--patch"]);
  const paths = from.args(ctx, given, repo);
  const some = byPath || paths.length > 0;
  const how = mode as ResetMode | null;
  const target = resolve(repo, rev, some || patch);
  hunks.check(patch);
  if (patch) {
    if (how !== null) throw fatal("options '--patch' and '--{hard,mixed,soft}' cannot be used together");
    const isHead = rev === "HEAD" || rev === "@";
    await selectPatches(repo, { verb: isHead ? "Unstage" : "Apply", where: isHead ? "" : "index", tree: target.tree, cached: true, toTree: !isHead, change: "index" }, paths, hunks);
    return 0;
  }
  if (some) {
    if (how === "mixed") ctx.warning("--mixed with paths is deprecated; use 'git reset -- <paths>' instead.");
    else if (how !== null) throw fatal(`Cannot do ${how} reset with paths.`);
  }
  const kind = how ?? "mixed";
  if (kind !== "soft" && (kind !== "mixed" || repo.workTree !== null)) repo.enterWorkTree();
  if (kind === "mixed" && repo.bare) throw fatal("mixed reset is not allowed in a bare repository");
  if (noteMissing && kind !== "mixed") throw fatal("the option '-N' requires '--mixed'");
  if ((kind === "soft" || kind === "keep") && (exists(ctx.fs, repo.gitPath("MERGE_HEAD")) || repo.readIndex().unmerged())) throw fatal(`Cannot do a ${kind} reset in the middle of a merge.`);

  if (kind !== "soft") {
    const lock = repo.lockIndex();
    try {
      const ix = repo.readIndex();
      if (kind === "mixed") {
        const wt = repo.workTree === null ? null : new WorkTree(repo, () => ix);
        const spec = some ? Pathspec.parse(repo, paths, {}, wt ? () => wt.converter().attributes : undefined) : undefined;
        resetEntries(repo, ix, target.tree, { spec, noteMissing });
        ix.skipWorktreeUpdated = true;
        if (wt && refresh) {
          const r = wt.refresh(ix);
          reportRefresh(ctx, ix, r, quiet ? null : "Unstaged changes after reset:");
        }
      } else {
        const files = { recurse: recurse.on(repo), origin: target.commit === null ? {} : originOf(repo, rev, target.commit), progress: !quiet && ctx.stderr.isTTY };
        if (!resetFiles(repo, ix, target.commit, kind, files)) throw fatal(`Could not reset index file to revision '${rev}'.`);
      }
      ix.writeTo(lock, { failure: "Could not write new index file." });
    } finally {
      lock.rollback();
    }
  }
  if (some) return 0;
  moveHead(repo, target.commit, rev, () => {
    if (kind === "hard" && !quiet && target.commit !== null) ctx.out(`HEAD is now at ${commitLine(repo, target.commit)}\n`);
  });
  return 0;
}

function splitArguments(repo: Repository, words: BStr[]): { rev: BStr; paths: BStr[]; byPath: boolean } {
  const first = words[0];
  if (first === undefined) return { rev: "HEAD", paths: [], byPath: false };
  if (first === "--") return { rev: "HEAD", paths: words.slice(1), byPath: words.length > 1 };
  const name = first === "-" ? "@{-1}" : first;
  if (words[1] === "--") return { rev: name, paths: words.slice(2), byPath: words.length > 2 };
  if (revisions(repo).find(name, { want: words.length > 1 ? "treeish" : "committish" }) !== null) {
    refuseBoth(repo, first);
    return { rev: name, paths: words.slice(1), byPath: words.length > 1 };
  }
  requirePath(repo, first, true);
  return { rev: "HEAD", paths: words, byPath: true };
}

/** What to reset to. An unborn branch is as good as an empty tree. */
function resolve(repo: Repository, name: BStr, onlyTree: boolean): { commit: Oid | null; tree: Oid | null } {
  if (name === "HEAD" && repo.head() === null) return { commit: null, tree: null };
  const oid = revisions(repo).find(name, { want: onlyTree ? "treeish" : "committish" })?.oid ?? null;
  if (oid === null) throw fatal(`Failed to resolve '${name}' as a valid ${onlyTree ? "tree" : "revision"}.`);
  if (onlyTree) {
    const tree = repo.peelTo(oid, "tree");
    if (tree === null) throw fatal(`Could not parse object '${name}'.`);
    return { commit: null, tree };
  }
  const commit = repo.peelTo(oid, "commit");
  if (commit === null) {
    repo.ctx.error(`object ${oid} is a ${repo.odb.typeOf(oid)}, not a commit`);
    throw fatal(`Could not parse object '${name}'.`);
  }
  return { commit, tree: repo.node(commit).tree };
}
