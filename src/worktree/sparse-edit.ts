import { Config } from "../config/config.js";
import { ConfigFile } from "../config/edit.js";
import type { Index } from "../index/index.js";
import { isDir } from "../platform/types.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { fatal, GitError } from "../util/errors.js";
import { mkdirs, readText, removeTree } from "../util/fsutil.js";
import { LockFile } from "../util/lock.js";
import { dirname, normalizeAbs } from "../util/paths.js";
import { Ignore, parseIgnore } from "./ignore.js";
import { sparseFile, SparsePatterns } from "./sparse.js";
import { followSparse } from "./unpack.js";
import { Walker } from "./untracked.js";
import { WorkTree } from "./worktree.js";

/** Changing which files a sparse checkout has. */

export interface SparseMode {
  /** Whole directories, not patterns. */
  cone?: boolean;
  /** Keep directories that are not checked out in one row of the index. */
  sparseIndex?: boolean;
}

/** What the pattern file has for a cone. */
export function coneText(cone: SparsePatterns): BStr {
  const glob = (dir: BStr): BStr => dir.replace(/[\\*?[]/g, "\\$&");
  let text = "/*\n!/*/\n";
  for (const d of [...cone.parents].sort()) text += `/${glob(d)}/\n!/${glob(d)}/*/\n`;
  for (const d of [...cone.recursive].sort()) text += `/${glob(d)}/\n`;
  return text;
}

export const readPatterns = (repo: Repository, text: BStr, cone: boolean, quiet = false): SparsePatterns =>
  new SparsePatterns(repo, parseIgnore(text, "", ""), cone, quiet);

export const isSparse = (repo: Repository): boolean => repo.config.bool("core.sparsecheckout", false);
export const isCone = (repo: Repository): boolean => repo.config.bool("core.sparsecheckoutcone", false);

/** Set values for this work tree alone. */
function configure(repo: Repository, values: readonly (readonly [BStr, boolean])[]): void {
  if (!values.length) return;
  const own = new ConfigFile(repo.ctx, repo.gitDir + "/config.worktree", repo.show(repo.gitDir + "/config.worktree"), { config: () => repo.config });
  if (!repo.worktreeConfigEnabled) splitConfig(repo);
  for (const [key, value] of values) own.set(key, String(value));
  repo.reloadConfig();
}

/** Let work trees have settings of their own. What only suits the main one moves into its file. */
function splitConfig(repo: Repository): void {
  const shared = repo.configFile;
  shared.set("extensions.worktreeConfig", "true");
  repo.layout.extensions.set("worktreeconfig", "true");
  const path = repo.commonDir + "/config.worktree";
  const main = new ConfigFile(repo.ctx, path, repo.show(path));
  const config = new Config();
  config.loadFile({ scope: "local", path: shared.path, shown: shared.shown }, repo.ctx, null);
  if (config.bool("core.bare", false)) {
    main.set("core.bare", "true");
    shared.unset("core.bare");
  }
  const top = config.get("core.worktree");
  if (top !== null) {
    main.set("core.worktree", top);
    shared.unset("core.worktree");
  }
}

/** Make the checkout sparse, as directories unless it was otherwise. Tells whether it goes by directories. */
export function turnOnSparse(repo: Repository, mode: SparseMode): boolean {
  const values: [BStr, boolean][] = [];
  const cone = mode.cone ?? (isSparse(repo) ? isCone(repo) : true);
  if (mode.cone !== undefined || !isSparse(repo)) values.push(["core.sparseCheckout", true], ["core.sparseCheckoutCone", cone]);
  if (mode.sparseIndex !== undefined) values.push(["index.sparse", mode.sparseIndex]);
  configure(repo, values);
  return cone;
}

/** Go back to a full checkout. The patterns stay in their file for the next time. */
export function turnOffSparse(repo: Repository): void {
  applyPatterns(repo, readPatterns(repo, "/*\n", true));
  configure(repo, [["core.sparseCheckout", false], ["core.sparseCheckoutCone", false], ["index.sparse", false]]);
}

/** Bring index and files in line, and store the patterns when there is a new text for them. */
export function applyPatterns(repo: Repository, patterns: SparsePatterns, text: BStr | null = null): void {
  const { ctx } = repo;
  const path = sparseFile(repo);
  let file: LockFile | null = null;
  if (text !== null) {
    mkdirs(ctx.fs, dirname(path));
    file = LockFile.take(ctx, path);
  }
  try {
    const lock = repo.lockIndex();
    try {
      const ix = repo.readIndex();
      if (ix.existed) {
        const wt = new WorkTree(repo, () => ix);
        followSparse(repo, ix, wt, patterns, ctx.stderr.isTTY);
        clearOutside(repo, ix, wt, patterns);
        ix.patterns = patterns;
        storeTrees(ix, patterns);
        ix.writeTo(lock);
      }
    } finally {
      lock.rollback();
    }
    file?.write(text!);
    file?.commit();
  } finally {
    file?.rollback();
  }
}

/** With whole directories left out, the index names them by their trees: have those stored. */
function storeTrees(ix: Index, patterns: SparsePatterns): void {
  if (!patterns.cone || patterns.full || !patterns.patterns.length || ix.unmerged()) return;
  try {
    ix.writeTree({ missingOk: true });
  } catch (e) {
    if (!(e instanceof GitError)) throw e;
  }
}

/** Directories that are not wanted but still there although no tracked file is. */
function* leftovers(repo: Repository, ix: Index, patterns: SparsePatterns): Generator<BStr> {
  for (const dir of ix.foldable(patterns)) {
    const st = repo.ctx.fs.lstat(repo.abs(dir));
    if (st && isDir(st.mode)) yield dir;
  }
}

/** Delete leftovers that hold nothing but ignored and unchanged files. */
function clearOutside(repo: Repository, ix: Index, wt: WorkTree, patterns: SparsePatterns): void {
  const ignore = new Ignore(repo, { standard: true, index: () => ix });
  const walker = new Walker(repo, ix, { ignore });
  const precious = (dir: BStr): boolean =>
    walker.list(dir + "/").some(({ path, dir: isDir }) => {
      if (ignore.ignored(path, isDir)) return false;
      if (isDir) return walker.isRepository(path) || precious(path);
      const e = ix.get(path);
      return !e || !wt.isUnchanged(ix, e, wt.lstat(path)!);
    });
  for (const dir of leftovers(repo, ix, patterns)) {
    if (precious(dir)) repo.ctx.warning(`directory '${dir}/' contains untracked files, but is not in the sparse-checkout cone`);
    else removeTree(repo.ctx.fs, repo.abs(dir));
  }
}

/** Delete what is left in directories that are not wanted. `each` hears of every file, or of the directories. */
export function cleanOutside(repo: Repository, ix: Index, patterns: SparsePatterns, o: { dryRun: boolean; files: boolean; each: (path: BStr) => void }): void {
  const { fs } = repo.ctx;
  const files = (dir: BStr): void => {
    for (const e of fs.readdir(repo.abs(dir))) {
      if (e.kind === "dir") files(`${dir}/${e.name}`);
      else o.each(`${dir}/${e.name}`);
    }
  };
  for (const dir of leftovers(repo, ix, patterns)) {
    if (o.files) files(dir);
    else o.each(dir + "/");
    if (!o.dryRun) removeTree(fs, repo.abs(dir));
  }
}

/** The stored patterns, or null when there are none. */
export const storedPatterns = (repo: Repository): BStr | null => readText(repo.ctx.fs, sparseFile(repo));

/** A directory for a cone as the user gave it, seen from the top of the work tree. */
export function coneDirectory(repo: Repository, arg: BStr, prefix: BStr): BStr {
  arg = arg.replace(/^[ \t\n\v\f\r]+|[ \t\n\v\f\r]+$/g, "");
  if (prefix !== "") {
    const path = repo.tryRepoPath(arg);
    if (path === null) {
      repo.refuseLost(arg);
      throw fatal(`'${arg}' is outside repository at '${repo.workTree}'`);
    }
    return path;
  }
  // The top has a name that no path can come back to.
  const top = "/\0";
  const full = normalizeAbs(`${top}/${arg}`);
  if (full !== top && !full.startsWith(top + "/")) throw fatal(`could not normalize path ${arg.replace(/\/+$/, "")}`);
  return full.slice(top.length + 1);
}
