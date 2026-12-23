import { runGit } from "../cli/nested.js";
import { ConfigFile } from "../config/edit.js";
import type { Repository } from "../repository.js";
import { isGitDir } from "../setup.js";
import type { BStr } from "../util/bytes.js";
import { ExitError, fatal } from "../util/errors.js";
import { exists, mkdirs, readDirOrEmpty, removeFile } from "../util/fsutil.js";
import { dirname } from "../util/paths.js";
import { S_IFLNK, S_IFMT } from "../platform/types.js";
import { connect } from "./connect.js";
import { checkGitDir, submoduleGitDir } from "./gitdir.js";
import { submoduleEnvChanges } from "./repo.js";

export interface CloneOptions {
  quiet: boolean;
  progress: boolean;
  references: BStr[];
  dissociate: boolean;
  /** Commits of history to get; 0 for all. */
  depth: number;
  requireInit: boolean;
  singleBranch: boolean | null;
  filter: BStr | null;
  refFormat: BStr | null;
  objectFormat: BStr | null;
}
export const cloneDefaults = (): CloneOptions => ({
  quiet: false, progress: false, references: [], dissociate: false, depth: 0, requireInit: false, singleBranch: null, filter: null, refFormat: null, objectFormat: null,
});

/** Fail when a submodule would be written through a symbolic link. */
export function refuseSymlinks(repo: Repository, path: BStr): void {
  const { ctx } = repo;
  const top = repo.requireWorkTree();
  const isLink = (p: BStr): boolean => ((ctx.fs.lstat(`${top}/${p}`)?.mode ?? 0) & S_IFMT) === S_IFLNK;
  for (let at = path.indexOf("/"); at > 0; at = path.indexOf("/", at + 1)) {
    const lead = path.slice(0, at);
    if (!isLink(lead)) continue;
    ctx.error(`expected '${lead}' in submodule path '${path}' not to be a symbolic link`);
    throw new ExitError(128);
  }
  if (!isLink(path)) return;
  ctx.error(`expected submodule path '${path}' not to be a symbolic link`);
  throw new ExitError(128);
}

/**
 * Get the repository of a submodule below the git directory of the superproject
 * and connect it with its place in the work tree. Nothing is checked out.
 */
export async function cloneSubmodule(repo: Repository, name: BStr, path: BStr, url: BStr, o: CloneOptions): Promise<void> {
  const { ctx } = repo;
  const { fs } = ctx;
  const place = path[0] === "/" ? path : `${repo.requireWorkTree()}/${path}`;
  checkGitDir(repo, name);
  if (path[0] !== "/") refuseSymlinks(repo, path);
  const gitDir = submoduleGitDir(repo, name);
  const used = (): boolean => readDirOrEmpty(fs, place).length > 0;
  if (o.requireInit && used()) throw fatal(`directory not empty: '${place}'`);
  if (!exists(fs, gitDir)) {
    const references = [...o.references, ...superprojectAlternates(repo, name)];
    mkdirs(fs, dirname(gitDir));
    const args: BStr[] = ["clone", "--no-checkout"];
    if (o.quiet) args.push("--quiet");
    if (o.progress) args.push("--progress");
    if (o.depth > 0) args.push(`--depth=${o.depth}`);
    for (const r of references) args.push("--reference", r);
    if (o.refFormat !== null) args.push(`--ref-storage-format=${o.refFormat}`);
    if (o.objectFormat !== null) args.push(`--object-storage-format=${o.objectFormat}`);
    if (o.dissociate) args.push("--dissociate");
    args.push("--separate-git-dir", gitDir);
    if (o.filter !== null) args.push(`--filter=${o.filter}`);
    if (o.singleBranch !== null) args.push(o.singleBranch ? "--single-branch" : "--no-single-branch");
    args.push("--", url, place);
    const r = await runGit(ctx, args, { cwd: repo.requireWorkTree(), env: submoduleEnvChanges(".git"), stdout: "inherit" });
    if (r.status !== 0) throw fatal(`clone of '${url}' into submodule path '${place}' failed`);
  } else removeFile(fs, `${gitDir}/index`);
  connect(repo, place, gitDir);
  if (!isGitDir(ctx, gitDir)) throw fatal(`gitfile does not point to a valid repository: ${place}/.git`);
  // Submodules of the submodule find their alternates the same way.
  const own = new ConfigFile(ctx, `${gitDir}/config`, repo.show(`${gitDir}/config`));
  for (const key of ["alternateLocation", "alternateErrorStrategy"]) {
    const v = repo.config.get(`submodule.${key.toLowerCase()}`);
    if (v !== null) own.set(`submodule.${key}`, v);
  }
}

/** Repositories of the same submodule next to the superproject's own alternates. */
function superprojectAlternates(repo: Repository, name: BStr): BStr[] {
  const { ctx, config } = repo;
  const where = config.get("submodule.alternatelocation");
  if (where === null) return [];
  const strategy = config.get("submodule.alternateerrorstrategy") ?? "die";
  if (!["die", "info", "ignore"].includes(strategy)) throw fatal(`Value '${strategy}' for submodule.alternateErrorStrategy is not recognized`);
  if (where === "no") return [];
  if (where !== "superproject") throw fatal(`Value '${where}' for submodule.alternateLocation is not recognized`);
  const out: BStr[] = [];
  for (const dir of repo.odb.directories().slice(1)) {
    if (!dir.endsWith("/objects")) continue;
    const theirs = `${dir.slice(0, -"objects".length)}modules/${name}/`;
    if (isGitDir(ctx, theirs.slice(0, -1))) {
      out.push(theirs);
      continue;
    }
    if (strategy === "ignore") continue;
    const problem = `submodule '${name}' cannot add alternate: path '${theirs}' does not exist`;
    if (strategy === "info") ctx.err(`${problem}\n`);
    else {
      ctx.hint(
        "An alternate computed from a superproject's alternate is invalid.\n" +
          "To allow Git to clone without an alternate in such a case, set\n" +
          "submodule.alternateErrorStrategy to 'info' or, equivalently, clone with\n" +
          "'--reference-if-able' instead of '--reference'.",
      );
      throw fatal(problem);
    }
  }
  return out;
}
