import { ConfigFile } from "../config/edit.js";
import { runGit } from "../cli/nested.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { forgetSubmodules, gitmodulesWritable, submodules } from "./modules.js";

/** Change .gitmodules in the work tree. */
export function gitmodulesFile(repo: Repository): ConfigFile {
  if (!gitmodulesWritable(repo)) throw fatal("please make sure that the .gitmodules file is in the working tree");
  return new ConfigFile(repo.ctx, repo.requireWorkTree() + "/.gitmodules", ".gitmodules");
}
/** Set (value) or remove (null) one setting of a submodule. Returns false when there was nothing to remove. */
export function editGitmodules(repo: Repository, name: BStr, item: string, value: BStr | null): boolean {
  const r = gitmodulesFile(repo).edit(`submodule.${name}.${item}`, value, { all: true });
  forgetSubmodules(repo);
  return r !== "missing";
}

/** The repository's own configuration file. */
export function ownConfig(repo: Repository): ConfigFile {
  return new ConfigFile(repo.ctx, repo.configPath, repo.show(repo.configPath));
}
export function setOwn(repo: Repository, key: BStr, value: BStr): void {
  ownConfig(repo).set(key, value);
  repo.reloadConfig();
}

export async function stageGitmodules(repo: Repository): Promise<void> {
  const r = await runGit(repo.ctx, ["add", "--force", "--", ".gitmodules"], { cwd: repo.requireWorkTree(), stdout: "inherit" });
  if (r.status !== 0) throw fatal("Failed to stage .gitmodules");
}

/** Name of the submodule .gitmodules describes at a path the user gave; fails when there is none. */
export function mappedName(repo: Repository, path: BStr): BStr {
  const s = submodules(repo).byPath(path);
  if (!s) throw fatal(`no submodule mapping found in .gitmodules for path '${path}'`);
  return s.name;
}

