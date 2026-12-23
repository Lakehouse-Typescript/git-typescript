import { ConfigFile } from "../config/edit.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { mkdirs, writeText } from "../util/fsutil.js";
import { relative } from "../util/paths.js";

/** Make a work tree and a git directory point at each other with relative paths. */
export function connect(repo: Repository, workTree: BStr, gitDir: BStr): void {
  const { ctx } = repo;
  const { fs } = ctx;
  const config = `${gitDir}/config`;
  mkdirs(fs, workTree);
  try {
    mkdirs(fs, gitDir);
  } catch {
    throw fatal(`could not create directories for ${config}`);
  }
  const tree = fs.realpath(workTree);
  const dir = fs.realpath(gitDir);
  writeText(fs, `${workTree}/.git`, `gitdir: ${relative(tree, dir)}\n`);
  new ConfigFile(ctx, config, repo.show(config)).set("core.worktree", relative(dir, tree));
}
