import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { isAbs, normalizeAbs } from "../util/paths.js";

/** The true path of a directory named from the top of the files, or the one given when there is none. */
export function realDir(repo: Repository, given: BStr): BStr {
  const { ctx } = repo;
  const path = isAbs(given) ? given : normalizeAbs(`${repo.workDir}/${given}`);
  try {
    return ctx.fs.realpath(path);
  } catch {
    return path;
  }
}

/** One of the object directories a repository reads from, however it is spelled; null when it is none of them. */
export function matchObjectDir(repo: Repository, given: BStr): BStr | null {
  if (given === "") throw fatal("The empty string is not a valid path", "INVALID_ARGUMENT");
  const want = realDir(repo, given);
  return repo.odb.directories().find((dir) => realDir(repo, dir) === want) ?? null;
}
