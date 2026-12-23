import type { Context } from "../context.js";
import { expandUser } from "../config/config.js";
import { Repository } from "../repository.js";
import { checkOwner, isGitDir, openLayout, readGitFile } from "../setup.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";

/**
 * Open the repository a client names. Unless `strict`, the ".git" inside a work
 * tree and a missing ".git" at the end are found too. Commands run for the
 * client see it as their current directory. With `anyOwner` it may belong to
 * somebody else, for services that run nothing that the repository configures.
 */
export function openServed(ctx: Context, dir: BStr, o: { strict?: boolean; anyOwner?: boolean } = {}): Repository {
  const found = locate(ctx, dir, o.strict ?? false);
  if (found === null) throw notServed(dir);
  if (!o.anyOwner) checkOwner(ctx, found.gitDir, null, found.gitFile);
  const env = { ...ctx.env, GIT_DIR: "." };
  const inner = ctx.derive({ cwd: found.gitDir, env });
  const layout = openLayout(inner, found.gitDir, null);
  const repo = new Repository(inner, layout);
  layout.bare = repo.config.bool("core.bare") ?? !/(^|\/)\.git$/.test(found.gitDir);
  return repo;
}

export function notServed(dir: BStr): Error {
  return fatal(`'${dir}' does not appear to be a git repository`, "NOT_A_REPOSITORY");
}

function locate(ctx: Context, dir: BStr, strict: boolean): { gitDir: BStr; gitFile: BStr | null } | null {
  const { fs } = ctx;
  const at = (p: BStr): { gitDir: BStr; gitFile: BStr | null } | null => {
    const st = fs.stat(p);
    if (!st) return null;
    if ((st.mode & 0o170000) !== 0o040000) {
      const target = readGitFile(ctx, p);
      return target === null ? null : { gitDir: target, gitFile: p };
    }
    return isGitDir(ctx, p) ? { gitDir: fs.realpath(p), gitFile: null } : null;
  };
  if (dir === "") return null;
  if (strict) return at(ctx.abs(dir));
  let base = dir.length > 1 ? dir.replace(/\/+$/, "") || "/" : dir;
  if (base.startsWith("~")) base = expandUser(base, ctx);
  base = ctx.abs(base);
  for (const end of ["/.git", "", ".git/.git", ".git"]) {
    const hit = at(base + end);
    if (hit) return hit;
  }
  return null;
}
