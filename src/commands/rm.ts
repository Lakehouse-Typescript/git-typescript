import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import { isFolded, type Index, type IndexEntry } from "../index/index.js";
import { MODE_TREE } from "../objects/tree.js";
import { isDir, isGitlink, type Stat } from "../platform/types.js";
import { Repository } from "../repository.js";
import { absorbGitDir } from "../submodule/absorb.js";
import { gitmodulesClean, removeFromGitmodules, stageGitmodules } from "../submodule/relocate.js";
import { submoduleDirt } from "../submodule/dirty.js";
import { checkGitFile, isPopulated, refuseSymlinks } from "../submodule/repo.js";
import { adviceOn } from "../util/advice.js";
import type { BStr } from "../util/bytes.js";
import { fatal, isErrno, strerror } from "../util/errors.js";
import { removeTree } from "../util/fsutil.js";
import { PathspecFile } from "../worktree/arguments.js";
import { Pathspec } from "../worktree/pathspec.js";
import { reportSparse, Stager } from "../worktree/stage.js";
import { WorkTree } from "../worktree/worktree.js";

export async function rm(c: Invocation): Promise<number> {
  const { ctx } = c;
  const o = { dryRun: false, quiet: false, cached: false, force: false, recursive: false, unmatched: false, sparse: false };
  const from = new PathspecFile();
  const opts = new Options(ctx, [
    "git rm [-f | --force] [-n] [-r] [--cached] [--ignore-unmatch]\n       [--quiet] [--pathspec-from-file=<file> [--pathspec-file-nul]]\n       [--] [<pathspec>...]",
  ])
    .bool("n,dry-run", "dry run", (v) => (o.dryRun = v))
    .bool("q,quiet", "do not list removed files", (v) => (o.quiet = v))
    .bool("cached", "only remove from the index", (v) => (o.cached = v))
    .bool("f,force", "override the up-to-date check", (v) => (o.force = v), { complete: "never" })
    .flag("r", "allow recursive removal", () => (o.recursive = true))
    .bool("ignore-unmatch", "exit with a zero status even if nothing matched", (v) => (o.unmatched = v))
    .bool("sparse", "allow updating entries outside of the sparse-checkout cone", (v) => (o.sparse = v));
  const paths = from.declare(opts) && from.args(ctx, opts.parse(c.args));
  // The index alone can be changed in a bare repository too, where the directory we are in stands in for the work tree.
  const repo = o.cached && c.repo.workTree === null ? new Repository(ctx, { ...c.repo.layout, workTree: ctx.cwd, prefix: "" }) : c.repo;
  if (!paths.length && repo.prefix === "") throw fatal("No pathspec was given. Which files should I remove?");
  if (!o.cached) repo.enterWorkTree();
  using lock = repo.lockIndex();
  const ix = repo.readIndex();
  const wt = new WorkTree(repo, () => ix);
  const spec = Pathspec.parse(repo, paths, { preferCwd: true }, () => wt.converter().attributes);
  wt.refresh(ix, { paths: (p) => spec.matches(p) });

  const stager = new Stager(repo, ix, wt, { sparse: o.sparse });
  const used = new Set<number>();
  const deep = new Set<number>();
  const list: IndexEntry[] = [];
  const outside: IndexEntry[] = [];
  for (const e of ix.rowsFor(spec)) {
    if (stager.outside(e.path, e)) outside.push(e);
    else {
      const here = new Set<number>();
      // A path in several stages is listed for each of them, unless it was named outright.
      if (spec.selects(e, here) && [...here].some((i) => spec.items[i]!.match !== e.path || !used.has(i))) list.push(e);
      for (const i of here) {
        used.add(i);
        if (recursive(spec.items[i]!.match, e.path)) deep.add(i);
      }
    }
  }
  if (list.some((e) => isGitlink(e.mode)) && !gitmodulesClean(ix, wt)) throw fatal("please stage your changes to .gitmodules or stash them to proceed");
  const beyond: BStr[] = [];
  const unmatched = new Set(spec.unused(used));
  const left = new Set<number>();
  for (const e of outside) spec.selects(e, left);
  // What only says which files to leave alone goes along with the paths that it is about.
  const anyLeft = spec.items.some((it, i) => !it.exclude && left.has(i));
  spec.items.forEach((it, i) => {
    if (used.has(i) && !it.exclude) {
      if (!o.recursive && deep.has(i)) throw fatal(`not removing '${it.original}' recursively without -r`);
    } else if (unmatched.has(it) && !o.unmatched) {
      if (it.exclude ? anyLeft : left.has(i)) beyond.push(it.original);
      else throw fatal(`pathspec '${it.original}' did not match any files`, "NOT_FOUND");
    }
  });
  reportSparse(repo, beyond);
  if (!list.length) return beyond.length ? 1 : 0;

  const links = new Map(list.filter((e) => isGitlink(e.mode)).map((e) => [e.path, e]));
  if (!o.cached) {
    for (const { path } of links.values()) {
      refuseSymlinks(repo, path);
      if (!repo.ctx.fs.lstat(`${wt.abs(path)}/.git`)) continue;
      checkGitFile(repo, path);
      absorbGitDir(repo, path, "");
    }
  }
  if (!o.force && refuse(repo, ix, wt, list, o.cached)) return 1;

  for (const e of list) {
    if (!o.quiet) ctx.out(`rm '${e.path}'\n`);
    if (!o.dryRun) ix.remove(e.path);
  }
  if (o.dryRun) return 0;
  if (!o.cached) removeFiles(repo, ix, wt, list, o.force);
  if (ix.changed) ix.writeTo(lock, { failure: "Unable to write new index file" });
  return beyond.length ? 1 : 0;
}

/** Whether a path is only selected for lying below the named directory. */
const recursive = (match: BStr, path: BStr): boolean => match === "" || (path.length > match.length && path.startsWith(match.endsWith("/") ? match : match + "/"));

function removeFiles(repo: Repository, ix: Index, wt: WorkTree, list: readonly IndexEntry[], force: boolean): void {
  const { fs, startDir } = repo.ctx;
  let done = false;
  let modules = false;
  for (const e of list) {
    if (isFolded(e)) continue;
    if (isGitlink(e.mode)) {
      const st = wt.lstat(e.path);
      const abs = wt.abs(e.path);
      const occupied = !force && `${startDir}/`.startsWith(`${abs}/`);
      if (st && !isDir(st.mode)) throw fatal(`could not remove '${e.path}'`);
      if (st) removeTree(fs, abs, occupied ? startDir : undefined);
      if (st && occupied) throw fatal(`could not remove '${e.path}'`);
      done = true;
      if (removeFromGitmodules(repo, e.path)) modules = true;
      continue;
    }
    try {
      fs.unlink(wt.abs(e.path));
      wt.removeEmptyParents(e.path);
      done = true;
    } catch (err) {
      if (isErrno(err, "ENOENT", "ENOTDIR")) {
        wt.removeEmptyParents(e.path);
        done = true;
      } else if (!done) throw fatal(`git rm: '${e.path}': ${strerror(err)}`);
    }
  }
  if (modules) stageGitmodules(ix, wt);
}

function lookup(repo: Repository, abs: BStr, path: BStr): Stat | null {
  try {
    return repo.ctx.fs.lstat(abs);
  } catch (err) {
    if (!isErrno(err, "ENOENT", "ENOTDIR")) repo.ctx.warning(`failed to stat '${path}': ${strerror(err)}`);
    return null;
  }
}

/** Whether something is in the directory of a submodule that is not checked out. */
const holdsOthers = (repo: Repository, path: BStr, st: Stat): boolean => isDir(st.mode) && !isPopulated(repo, path) && repo.ctx.fs.readdir(repo.workTree + "/" + path).length > 0;

/** Refuse to lose content that is not in HEAD. */
function refuse(repo: Repository, ix: Index, wt: WorkTree, list: readonly IndexEntry[], cached: boolean): boolean {
  const { ctx, config } = repo;
  const head = repo.head();
  const both: BStr[] = [];
  const staged: BStr[] = [];
  const local: BStr[] = [];
  for (const listed of list) {
    // An unmerged file is there to be resolved, but a submodule may still hold work.
    const e = listed.stage === 0 ? listed : ix.get(listed.path, 2);
    const link = isGitlink(e?.mode ?? 0);
    if (!e || (e.stage !== 0 && !link)) continue;
    // Symbolic links on the way are followed, as they are when the file is removed.
    const st = lookup(repo, wt.abs(e.path), e.path);
    if (!st || (isDir(st.mode) && !link)) continue;
    if (link && isDir(st.mode)) checkGitFile(repo, e.path);
    const changed = wt.isModified(ix, e, st) || (link && !cached && (submoduleDirt(repo, e.path, "always") !== 0 || holdsOthers(repo, e.path, st)));
    const old = head === null ? null : repo.treeEntry(head, e.path);
    const differs = !old || old.mode === MODE_TREE || old.oid !== e.oid || old.mode !== e.mode;
    if (changed && differs) {
      if (!cached || !e.intentToAdd) both.push(e.path);
    } else if (!cached) {
      if (differs) staged.push(e.path);
      if (changed) local.push(e.path);
    }
  }
  const hints = adviceOn(ctx, config, "rmHints");
  const tell = (paths: BStr[], one: BStr, many: BStr, hint: BStr): void => {
    if (paths.length) ctx.error(`${paths.length > 1 ? many : one}${paths.map((p) => `\n    ${p}`).join("")}${hints ? hint : ""}`, "WOULD_OVERWRITE");
  };
  const keep = "\n(use --cached to keep the file, or -f to force removal)";
  tell(both, "the following file has staged content different from both the\nfile and the HEAD:", "the following files have staged content different from both the\nfile and the HEAD:", "\n(use -f to force removal)");
  tell(staged, "the following file has changes staged in the index:", "the following files have changes staged in the index:", keep);
  tell(local, "the following file has local modifications:", "the following files have local modifications:", keep);
  return both.length + staged.length + local.length > 0;
}
