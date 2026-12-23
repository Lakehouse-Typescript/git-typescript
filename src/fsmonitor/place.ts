import type { Repository } from "../repository.js";
import { fatal, type GitError } from "../util/errors.js";
import { unbin, type BStr } from "../util/bytes.js";

/** Why the repository cannot be watched, or null when it can. */
export function monitorObstacle(repo: Repository): BStr | null {
  const { ctx, workTree } = repo;
  const { fs } = ctx;
  const because = (what: BStr, path: BStr, why = ""): BStr => `${what} '${path}' is incompatible with fsmonitor${why}`;
  if (workTree === null) return because("bare repository", repo.gitDir);
  if (!fs.stat(workTree)) return because("repository", workTree, " due to errors");
  if (!fs.isRemote) return null;
  if (fs.isRemote(workTree) && !repo.config.bool("fsmonitor.allowremote", false)) return because("remote repository", workTree);
  const dir = socketDir(repo);
  return fs.stat(dir) && fs.isRemote(dir) ? because("socket directory", dir, " due to lack of Unix sockets support") : null;
}

export const monitorFailure = (obstacle: BStr): GitError => fatal(obstacle, "UNSUPPORTED");

/** Sockets work on local disks only, so the one of a repository elsewhere is in the home directory. */
function socketDir(repo: Repository): BStr {
  const { fs } = repo.ctx;
  if (!fs.isRemote?.(repo.gitDir)) return repo.gitDir;
  return repo.config.path("fsmonitor.socketdir", repo.ctx) || (repo.ctx.home() ?? repo.gitDir);
}

/** Where the daemon of a work tree listens. */
export function socketPath(repo: Repository): BStr {
  const dir = socketDir(repo);
  if (dir === repo.gitDir) return `${dir}/fsmonitor--daemon.ipc`;
  return `${dir}/.git-fsmonitor-${repo.ctx.platform.hash("sha1", unbin(repo.requireWorkTree()))}`;
}
