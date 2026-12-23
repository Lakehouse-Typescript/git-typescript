import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { join } from "../util/paths.js";
import { revisions } from "./parse.js";

/** Telling revisions and paths apart on a command line. */

const HINT = "Use '--' to separate paths from revisions, like this:\n'git <command> [<revision>...] -- [<file>...]'";

/** Whether a path argument makes sense without a file of that name. */
const looksLikePathspec = (a: BStr): boolean => a.startsWith(":(") || a.startsWith(":/") || a.startsWith(":!") || a.startsWith(":^") || /[*?[\\]/.test(a);

function onDisk(repo: Repository, arg: BStr): boolean {
  if (arg.startsWith(":/")) {
    if (arg.length === 2) return true;
    arg = arg.slice(2);
    return repo.workTree !== null && repo.ctx.fs.lstat(join(repo.workTree, arg)) !== null;
  }
  if (looksLikePathspec(arg)) return true;
  const base = repo.workTree === null ? repo.ctx.cwd : join(repo.workTree, repo.prefix);
  try {
    return repo.ctx.fs.lstat(join(base, arg)) !== null;
  } catch {
    return false;
  }
}

/** Complain when a revision could also be a file. */
export function refuseBoth(repo: Repository, arg: BStr): void {
  if (repo.workTree === null || arg.startsWith(":") || looksLikePathspec(arg) || !onDisk(repo, arg)) return;
  throw fatal(`ambiguous argument '${arg}': both revision and filename\n${HINT}`, "INVALID_ARGUMENT");
}

export function requirePath(repo: Repository, arg: BStr, first: boolean): void {
  if (arg.startsWith("-")) throw fatal(`option '${arg}' must come before non-option arguments`, "INVALID_ARGUMENT");
  if (onDisk(repo, arg)) return;
  if (first) throw revisions(repo).unknown(arg);
  throw fatal(`${arg}: no such path in the working tree.\nUse 'git <command> -- <path>...' to specify paths that do not exist locally.`, "NOT_FOUND");
}
