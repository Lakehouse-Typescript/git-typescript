import { ConfigFile } from "../config/edit.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { mkdirs, writeText } from "../util/fsutil.js";
import { dirname, relative } from "../util/paths.js";

/** Make a work tree and a git directory point at each other with relative paths. */
export function connect(repo: Repository, workTree: BStr, gitDir: BStr): void {
  const { ctx } = repo;
  const { fs } = ctx;
  mkdirs(fs, workTree);
  const tree = fs.realpath(workTree);
  const dir = fs.realpath(gitDir);
  writeText(fs, `${workTree}/.git`, `gitdir: ${relative(tree, dir)}\n`);
  mkdirs(fs, dirname(`${gitDir}/config`));
  new ConfigFile(ctx, `${gitDir}/config`, repo.show(`${gitDir}/config`)).set("core.worktree", relative(dir, tree));
}
