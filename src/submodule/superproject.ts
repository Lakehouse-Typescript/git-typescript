import { Repository } from "../repository.js";
import { MODE_GITLINK } from "../objects/tree.js";
import type { BStr } from "../util/bytes.js";
import { dirname } from "../util/paths.js";
import { submoduleEnv } from "./repo.js";

/** Work tree of the repository that has this one as a submodule, or null. */
export function superprojectWorkTree(repo: Repository): BStr | null {
  const { workTree, ctx } = repo;
  if (workTree === null || workTree === "/") return null;
  const env = submoduleEnv(ctx.env);
  delete env["GIT_DIR"];
  const outer = Repository.discover(ctx.derive({ cwd: dirname(workTree), env }), { gently: true });
  if (!outer || outer.workTree === null) return null;
  const path = workTree.slice(outer.workTree === "/" ? 1 : outer.workTree.length + 1);
  return outer.readIndex().entries.some((e) => e.path === path && e.mode === MODE_GITLINK) ? outer.workTree : null;
}
