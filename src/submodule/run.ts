import { runGit, type NestedOptions, type NestedResult } from "../cli/nested.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { submoduleEnvChanges } from "./repo.js";

/** Run a git command inside a submodule. */
export function gitInside(repo: Repository, path: BStr, args: readonly BStr[], o: NestedOptions = {}): Promise<NestedResult> {
  return runGit(repo.ctx, args, { ...o, cwd: `${repo.requireWorkTree()}/${path}`, env: { ...submoduleEnvChanges(".git"), ...o.env } });
}

/** Run one that only answers a question: the trimmed answer, or null when it failed or said nothing. */
export async function askInside(repo: Repository, path: BStr, args: readonly BStr[]): Promise<BStr | null> {
  const r = await gitInside(repo, path, args, { stderr: "ignore" });
  const line = r.stdout.replace(/\n+$/, "");
  return r.status === 0 && line !== "" ? line : null;
}
