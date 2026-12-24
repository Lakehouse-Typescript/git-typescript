import type { Repository } from "../repository.js";
import { Describer } from "../revision/describe.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import type { Oid } from "../objects/hash.js";
import type { Gitlink, Names } from "./links.js";
import { PipeClosed } from "../util/io.js";
import { isActiveSubmodule, submodules } from "./modules.js";
import { checkGitFile, isPopulated, openSubmodule, submoduleEnv } from "./repo.js";
import { askInside, gitInside } from "./run.js";

/** A readable name for a submodule's commit: a tag near it, or whatever ref leads to it. */
async function describeCommit(repo: Repository, path: BStr, oid: Oid): Promise<BStr | null> {
  const sub = openSubmodule(repo, path);
  if (!sub || !sub.odb.has(oid)) return null;
  return (
    new Describer(sub, { quiet: true }).tryDescribe(oid) ??
    new Describer(sub, { tags: true, quiet: true }).tryDescribe(oid) ??
    (await askInside(repo, path, ["describe", "--contains", oid])) ??
    new Describer(sub, { all: true, always: true, quiet: true }).tryDescribe(oid)
  );
}

export interface StatusOptions {
  quiet: boolean;
  cached: boolean;
  recursive: boolean;
}

/** One line of `git submodule status`, and those of the submodules inside. */
export async function submoduleStatus(repo: Repository, link: Gitlink, names: Names, o: StatusOptions): Promise<void> {
  const { ctx } = repo;
  const { path } = link;
  const shown = names.show(path);
  const s = submodules(repo).byPath(path);
  if (!s) throw fatal(`no submodule mapping found in .gitmodules for path '${path}'`);
  const print = async (mark: string, oid: Oid, describe: boolean): Promise<void> => {
    if (o.quiet) return;
    const name = describe ? await describeCommit(repo, path, oid) : null;
    ctx.out(`${mark}${oid} ${shown}${name === null ? "" : ` (${name})`}\n`);
  };
  if (link.unmerged) return print("U", repo.algo.nullOid, false);
  const active = isActiveSubmodule(repo, path, s.name);
  checkGitFile(repo, path);
  if (!active || !isPopulated(repo, path)) return print("-", link.oid, false);
  const head = openSubmodule(repo, path)?.head() ?? null;
  if (head === null || head === link.oid) await print(" ", link.oid, true);
  else await print("+", o.cached ? link.oid : head, true);
  if (!o.recursive) return;
  const args = ["submodule--helper", "status", "--recursive", ...(o.cached ? ["--cached"] : []), ...(o.quiet ? ["--quiet"] : []), names.nested(path)];
  const r = await gitInside(repo, path, args, { stdout: "inherit" });
  if (r.status === new PipeClosed().status) throw new PipeClosed();
  if (r.status !== 0) throw fatal(`failed to recurse into submodule '${path}'`);
}

/** Run a command of the user in one submodule, then in those inside it. */
export async function forSubmodule(repo: Repository, link: Gitlink, names: Names, command: readonly BStr[], o: { quiet: boolean; recursive: boolean }): Promise<void> {
  const { ctx } = repo;
  const { path } = link;
  const shown = names.show(path);
  const s = submodules(repo).byPath(path);
  if (!s) throw fatal(`No url found for submodule path '${shown}' in .gitmodules`);
  checkGitFile(repo, path);
  if (!isPopulated(repo, path)) return;
  if (!o.quiet) ctx.out(`Entering '${shown}'\n`);
  const cwd = `${repo.requireWorkTree()}/${path}`;
  const env = submoduleEnv(ctx.env);
  let status = 0;
  if (command.length === 1) {
    // A single word is a line for the shell. It sees "path" as a shell variable only,
    // since programs on some systems take a variable of that name for PATH.
    const line = `path='${path.replace(/['!]/g, "'\\$&'")}'; ${command[0]}`;
    const vars = { name: s.name, sm_path: path, displaypath: shown, sha1: link.oid, toplevel: repo.requireWorkTree() };
    status = (await ctx.runOpen([line], { shell: true, cwd, env: { ...env, ...vars }, stdin: "inherit", stdout: "inherit" })).status;
  } else if (command.length) status = (await ctx.runOpen(command, { shell: true, cwd, env, stdin: "inherit", stdout: "inherit" })).status;
  if (status !== 0) throw fatal(`run_command returned non-zero status for ${shown}\n.`);
  if (!o.recursive) return;
  const args = ["submodule--helper", "foreach", "--recursive", ...(o.quiet ? ["--quiet"] : []), names.nested(path), "--", ...command];
  const r = await gitInside(repo, path, args, { stdin: "inherit", stdout: "inherit" });
  if (r.status !== 0) throw fatal(`run_command returned non-zero status while recursing in the nested submodules of ${shown}\n.`);
}
