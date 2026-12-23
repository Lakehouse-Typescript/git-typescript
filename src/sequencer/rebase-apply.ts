import { runGit } from "../cli/nested.js";
import { reflogAction } from "../commit/create.js";
import { autoMaintenance } from "../commit/maintenance.js";
import type { Repository } from "../repository.js";
import { isAncestor } from "../revision/graph.js";
import type { BStr } from "../util/bytes.js";
import { strerror } from "../util/errors.js";
import { removeFile } from "../util/fsutil.js";
import { MemoryOutput } from "../util/io.js";
import { moveBranch, restoreAutostash } from "./rebase-finish.js";
import type { RebasePoints, RebaseRequest } from "./rebase-start.js";
import type { RebaseState } from "./rebase-state.js";
import { RESOLVE } from "./rebase.js";
import { moveHead } from "./site.js";

/** Rebasing with `git format-patch` and `git am`. */

export async function applyPatches(repo: Repository, state: RebaseState, p: RebasePoints, r: RebaseRequest, giveUp: (status: number) => Promise<number>): Promise<number> {
  const { ctx } = repo;
  const { options: o } = r;
  const action = reflogAction(repo, "rebase");
  const branch = p.branch ?? "detached HEAD";
  if (!o.quiet) ctx.out("First, rewinding head to replay your work on top of it...\n");
  repo.refs.update("ORIG_HEAD", p.head, undefined, { noDeref: true, skipLog: true });
  if (!moveHead(repo, p.onto, null, `${action} (start): checkout ${p.ontoName}`)) {
    ctx.error("Could not detach HEAD");
    return giveUp(1);
  }
  // The state directory belongs to `git am` as long as that runs.
  const stash = state.line("autostash");
  const save = (): void => {
    state.create();
    state.write("head-name", `${branch}\n`);
    state.write("onto", `${p.onto}\n`);
    state.write("orig-head", `${p.head}\n`);
    if (stash !== null) state.write("autostash", `${stash}\n`);
    if (o.quiet) state.write("quiet", "t\n");
    if (o.verbose) state.write("verbose", "");
  };
  if (isAncestor(repo, p.head, p.onto)) {
    if (!o.quiet) ctx.out(`Fast-forwarded ${branch === "detached HEAD" ? "HEAD" : branch.replace(/^refs\/heads\//, "")} to ${p.ontoName}.\n`);
    save();
    return finishPatches(repo, state, o.quiet);
  }
  const from = p.restrict ?? p.upstream ?? p.onto;
  const back = (): Promise<number> => {
    moveHead(repo, p.head, p.branch, `${action} (abort): returning to ${branch}`);
    return giveUp(1);
  };
  ctx.stdout.flush();
  const patches = new MemoryOutput();
  const cwd = repo.workTree ?? ctx.cwd;
  const made = await runGit(ctx, [
    "format-patch", "-k", "--stdout", "--full-index", "--cherry-pick", "--right-only", "--default-prefix", "--no-renames", "--no-cover-letter", "--pretty=mboxrd", "--topo-order", "--no-base", `${from}...${p.head}`,
  ], { cwd, stdout: patches });
  if (made.status !== 0) {
    ctx.error(`\ngit encountered an error while preparing the patches to replay\nthese revisions:\n\n    ${from}..${p.head}\n\nAs a result, git cannot rebase them.`);
    return back();
  }
  const file = repo.gitPath("rebased-patches");
  try {
    ctx.fs.writeFile(file, patches.bytes());
  } catch (e) {
    ctx.error(`could not open '${repo.shownGitPath("rebased-patches")}' for writing: ${strerror(e)}`);
    return back();
  }
  state.clear();
  const status = await am(repo, ["--rebasing", `--resolvemsg=${RESOLVE}`, "--patch-format=mboxrd", ...r.mail], patches.bytes());
  removeFile(ctx.fs, file);
  if (status !== 0) {
    if (state.exists) save();
    return status;
  }
  save();
  return finishPatches(repo, state, o.quiet);
}

async function am(repo: Repository, args: readonly BStr[], stdin: Uint8Array | "inherit"): Promise<number> {
  const { ctx } = repo;
  const { status } = await runGit(ctx, ["am", ...args], { cwd: repo.workTree ?? ctx.cwd, stdin, stdout: "inherit", env: { GIT_REFLOG_ACTION: `${reflogAction(repo, "rebase")} (pick)` } });
  return status;
}

async function finishPatches(repo: Repository, state: RebaseState, quiet: boolean): Promise<number> {
  moveBranch(repo, state, `${reflogAction(repo, "rebase")} (finish)`);
  await restoreAutostash(repo, state);
  state.clear();
  await autoMaintenance(repo, quiet);
  return 0;
}

/** Go on after a patch that did not apply, or leave it out. */
export async function resumePatches(repo: Repository, state: RebaseState, how: "--resolved" | "--skip"): Promise<number> {
  const kept = ["head-name", "onto", "orig-head", "autostash"].map((n) => [n, state.read(n)] as const);
  const quiet = state.line("quiet") === "t";
  const status = await am(repo, [how, `--resolvemsg=${RESOLVE}`], "inherit");
  if (status !== 0) return status;
  state.create();
  for (const [name, text] of kept) if (text !== null) state.write(name, text);
  return finishPatches(repo, state, quiet);
}
