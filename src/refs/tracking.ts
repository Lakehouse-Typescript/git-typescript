import { badVariable, type Config } from "../config/config.js";
import type { Repository } from "../repository.js";
import { sourcesOf as sourcesIn } from "../transport/refspec.js";
import { remotesOf } from "../transport/remote.js";
import type { BStr } from "../util/bytes.js";
import { adviceOn } from "../util/advice.js";
import { ExitError, fatal, GitError } from "../util/errors.js";

/** branch.<name>.remote and branch.<name>.merge: what a branch follows. */

/** When a new branch follows the one it starts at. "direct" and "inherit" come from the command line. */
export type Track = "never" | "remote" | "always" | "simple" | "direct" | "inherit";

export const shortBranch = (ref: BStr): BStr => (ref.startsWith("refs/heads/") ? ref.slice(11) : ref);

export function defaultTrack(config: Config): Track {
  const e = config.entry("branch.autosetupmerge");
  if (e === null) return "remote";
  if (e.value === "always" || e.value === "inherit" || e.value === "simple") return e.value;
  return config.bool("branch.autosetupmerge") ? "remote" : "never";
}

export function rebasesByDefault(config: Config, remote: BStr): boolean {
  const e = config.entry("branch.autosetuprebase");
  switch (e?.value) {
    case undefined:
    case "never":
      return false;
    case "local":
      return remote === ".";
    case "remote":
      return remote !== ".";
    case "always":
      return true;
    default:
      throw badVariable(e!, "malformed value for branch.autosetuprebase");
  }
}

interface Source {
  remote: BStr;
  /** Ref on the remote. */
  ref: BStr;
}

/** Where fetching gets the contents of `ref` from; one entry per remote. */
function sourcesOf(repo: Repository, ref: BStr): Source[] {
  const out: Source[] = [];
  for (const r of remotesOf(repo).all()) {
    const from = sourcesIn(r.fetchSpecs, ref);
    if (from.length) out.push({ remote: r.name, ref: from[0]! });
  }
  return out;
}

/** Whether a branch can follow the ref. */
export const isTrackable = (repo: Repository, ref: BStr): boolean => ref.startsWith("refs/heads/") || sourcesOf(repo, ref).length > 0;

/** Make `branch` follow `ref`, a local or remote-tracking branch, as far as `track` asks for it. False when that cannot be written down. */
export function setUpTracking(repo: Repository, branch: BStr, ref: BStr, track: Track, quiet = false): boolean {
  const { ctx, config } = repo;
  if (track === "never") return true;
  if (track === "inherit") {
    const from = shortBranch(ref);
    const { remote, merge } = remotesOf(repo).branch(from);
    if (remote === null) ctx.warning(`asked to inherit tracking from '${from}', but no remote is set`);
    else if (merge.length === 0) ctx.warning(`asked to inherit tracking from '${from}', but no merge configuration is set`);
    else return follow(repo, branch, remote, merge, quiet, true);
    return true;
  }
  const from = sourcesOf(repo, ref);
  if (from.length > 1) {
    ctx.report("fatal: ", `not tracking: ambiguous information for ref '${ref}'`);
    if (adviceOn(ctx, config, "ambiguousFetchRefspec")) {
      ctx.hint(`There are multiple remotes whose fetch refspecs map to the remote
tracking ref '${ref}':
${from.map((s) => `  ${s.remote}\n`).join("")}
This is typically a configuration error.

To support setting up tracking branches, ensure that
different remotes' fetch refspecs map into different
tracking namespaces.`);
    }
    throw new ExitError(128);
  }
  if (from.length === 1) {
    const { remote, ref: theirs } = from[0]!;
    if (track === "simple" && shortBranch(theirs) !== branch) return true;
    return follow(repo, branch, remote, [theirs], quiet);
  }
  return (track !== "always" && track !== "direct") || follow(repo, branch, ".", [ref], quiet);
}

/** Write the settings down and say so. False, after a complaint, when that fails. `named`: also name the remote when it is this repository. */
export function follow(repo: Repository, branch: BStr, remote: BStr, merge: readonly BStr[], quiet = false, named = false): boolean {
  const { ctx, config } = repo;
  if (remote === "." && merge.length === 1 && merge[0] === `refs/heads/${branch}`) {
    ctx.warning(`not setting branch '${branch}' as its own upstream`);
    return true;
  }
  const rebase = rebasesByDefault(config, remote);
  if (rebase && merge.length > 1) throw fatal("cannot inherit upstream tracking configuration of multiple refs when rebasing is requested", "CONFIG_INVALID");
  try {
    const f = repo.configFile;
    f.edit(`branch.${branch}.remote`, remote, { all: true, untraced: true });
    f.unset(`branch.${branch}.merge`);
    for (const m of merge) f.add(`branch.${branch}.merge`, m);
    if (rebase) f.edit(`branch.${branch}.rebase`, "true", { all: true, untraced: true });
  } catch (e) {
    if (!(e instanceof GitError)) throw e;
    ctx.error(e.message);
    ctx.error("unable to write upstream branch configuration");
    ctx.hint(`\nAfter fixing the error cause you may try to fix up\nthe remote tracking information by invoking:\n  git branch --set-upstream-to=${remote === "." ? "" : `${remote}/`}${shortBranch(merge[0]!)}`);
    return false;
  } finally {
    repo.reloadConfig();
  }
  if (quiet) return true;
  const names = merge.map((m) => (remote === "." && merge.length === 1 && !named ? shortBranch(m) : `${remote}/${shortBranch(m)}`));
  if (names.length > 1) ctx.out(`branch '${branch}' set up to track:\n${names.map((n) => `  ${n}\n`).join("")}`);
  else ctx.out(`branch '${branch}' set up to track '${names[0]}'${rebase ? " by rebasing" : ""}.\n`);
  return true;
}

/** Forget what the branch follows. */
export function unfollow(repo: Repository, branch: BStr): void {
  for (const key of ["remote", "merge"]) {
    try {
      repo.configFile.unset(`branch.${branch}.${key}`);
    } catch (e) {
      if (!(e instanceof GitError)) throw e;
      throw new GitError(e.code, `could not unset 'branch.${branch}.${key}'`, { detail: e.message });
    }
  }
  repo.reloadConfig();
}

export const UPSTREAM_ADVICE = `
If you are planning on basing your work on an upstream
branch that already exists at the remote, you may need to
run "git fetch" to retrieve it.

If you are planning to push out a new local branch that
will track its remote counterpart, you may want to use
"git push -u" to set the upstream config as you push.`;
