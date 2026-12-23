import type { Oid } from "../objects/hash.js";
import { isGitlink } from "../platform/types.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { ExitError } from "../util/errors.js";
import { Pathspec } from "../worktree/pathspec.js";

/** A submodule as the index records it. */
export interface Gitlink {
  path: BStr;
  oid: Oid;
  unmerged: boolean;
}

/** The gitlinks that the arguments select. Fails when an argument matches nothing in the index. */
export function gitlinks(repo: Repository, args: readonly BStr[]): Gitlink[] {
  const spec = Pathspec.parse(repo, args, { preferFull: true });
  const used = new Set<number>();
  const out: Gitlink[] = [];
  for (const e of repo.readIndex().entries) {
    if (!spec.matches(e.path, isGitlink(e.mode), used)) continue;
    if (!isGitlink(e.mode) || out.at(-1)?.path === e.path) continue;
    out.push({ path: e.path, oid: e.oid, unmerged: e.stage !== 0 });
  }
  const missing = spec.unused(used);
  if (missing.length) {
    for (const it of missing) repo.ctx.error(`pathspec '${it.original}' did not match any file(s) known to git`);
    throw new ExitError(1);
  }
  return out;
}

/** Paths of all submodules in the index. */
export function gitlinkPaths(repo: Repository): BStr[] {
  return [...new Set(repo.readIndex().entries.filter((e) => isGitlink(e.mode)).map((e) => e.path))];
}

/** How messages name submodules: from the user's directory, or below the submodule we are in when a superproject called us. */
export class Names {
  constructor(
    private readonly repo: Repository,
    readonly superPrefix: BStr | null,
  ) {}
  show(path: BStr): BStr {
    return this.superPrefix === null ? this.repo.relPath(path) : this.superPrefix + path;
  }
  /** Argument for the same work one level down. */
  nested(path: BStr): BStr {
    return `--super-prefix=${this.show(path)}/`;
  }
}
