import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { join } from "../util/paths.js";
import { revisions } from "./parse.js";

/** Telling revisions and paths apart on a command line. */

const HINT = "Use '--' to separate paths from revisions, like this:\n'git <command> [<revision>...] -- [<file>...]'";

const isThere = (repo: Repository, path: BStr, prefix: BStr): boolean => {
  const { ctx, workTree, layout } = repo;
  // Outside of the work tree names count from the current directory.
  const base = workTree === null || layout.prefix === null ? ctx.cwd : join(workTree, prefix);
  try {
    return path + prefix !== "" && ctx.fs.lstat(join(base, path)) !== null;
  } catch {
    return false;
  }
};

/** Whether a file of that name exists; ":/" starts at the top. */
function namesFile(repo: Repository, arg: BStr, prefix = repo.prefix): boolean {
  if (!arg.startsWith(":/")) return isThere(repo, arg, prefix);
  return arg.length > 2 && repo.workTree !== null && isThere(repo, join(repo.workTree, arg.slice(2)), prefix);
}

/** Whether a path argument makes sense: patterns do without a file. */
export function looksLikePath(repo: Repository, arg: BStr): boolean {
  if (arg === ":/" || arg.startsWith(":(")) return true;
  if (/^:[!^]$/.test(arg)) return true;
  if (/^:[!^]/.test(arg)) arg = arg.slice(2);
  return /^(?:[^\\]|\\[^])*?[*?[]/.test(arg) || namesFile(repo, arg);
}

/** Complain when a revision could also be a file below `prefix`. */
export function refuseBoth(repo: Repository, arg: BStr, prefix = repo.prefix): void {
  if (repo.workTree === null || !namesFile(repo, arg, prefix)) return;
  throw fatal(`ambiguous argument '${arg}': both revision and filename\n${HINT}`, "INVALID_ARGUMENT");
}

export function requirePath(repo: Repository, arg: BStr, first: boolean): void {
  if (arg.startsWith("-")) throw fatal(`option '${arg}' must come before non-option arguments`, "INVALID_ARGUMENT");
  if (looksLikePath(repo, arg)) return;
  if (first) throw revisions(repo).unknown(arg);
  throw fatal(`${arg}: no such path in the working tree.\nUse 'git <command> -- <path>...' to specify paths that do not exist locally.`, "NOT_FOUND");
}
