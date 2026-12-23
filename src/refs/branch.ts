import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { revisions } from "../revision/parse.js";
import { worktreeUsing } from "../worktree/linked.js";
import type { BStr } from "../util/bytes.js";
import { adviceText } from "../util/advice.js";
import { fatal, ExitError, GitError } from "../util/errors.js";
import { commitBehind } from "./item.js";
import { isValidRefName } from "./names.js";
import { defaultTrack, isTrackable, rebasesByDefault, setUpTracking, UPSTREAM_ADVICE, type Track } from "./tracking.js";

/** Names of local branches and making new ones, for branch, checkout, switch and worktree. */

/** Short name of the local branch a user means ("@{-1}" and "@{upstream}" included), or null when none could be called that. */
export function branchName(repo: Repository | null, text: BStr): BStr | null {
  const name = (repo && revisions(repo).expandBranch(text, { local: true })) ?? text;
  return name.startsWith("-") || name === "HEAD" || !isValidRefName(`refs/heads/${name}`) ? null : name;
}

export function badBranchName(repo: Repository, message: string): GitError {
  return new GitError("REF_INVALID", message, { advice: adviceText(repo.ctx, repo.config, "refSyntax", "See 'git help check-ref-format'") });
}

/** Name for a branch that may be new. Refuses names that cannot be, and existing branches unless forced. */
export function newBranchName(repo: Repository, text: BStr, force = false): BStr {
  const name = branchName(repo, text);
  if (name === null) throw badBranchName(repo, `'${text}' is not a valid branch name`);
  if (repo.refs.oid(`refs/heads/${name}`) === null) return name;
  if (!force) throw fatal(`a branch named '${name}' already exists`, "REF_CONFLICT");
  const w = worktreeUsing(repo, `refs/heads/${name}`);
  if (w) throw fatal(`cannot force update the branch '${name}' used by worktree at '${w.path}'`, "REF_CONFLICT");
  return name;
}

export interface BranchPoint {
  commit: Oid;
  /** The branch it was named by, when a new one could follow it. */
  ref: BStr | null;
}

/** The commit a new branch starts at. With `follow`, it must be a branch. */
export function branchPoint(repo: Repository, start: BStr, follow = false): BranchPoint {
  const rev = revisions(repo);
  const oid = rev.findOrBase(start);
  if (oid === null) {
    if (!follow) throw fatal(`not a valid object name: '${start}'`, "REVISION_NOT_FOUND");
    const advice = adviceText(repo.ctx, repo.config, "setUpstreamFailure", UPSTREAM_ADVICE);
    throw new GitError("REVISION_NOT_FOUND", `the requested upstream branch '${start}' does not exist`, { advice });
  }
  const m = rev.findRef(start);
  if (m !== null && m.count > 1) throw fatal(`ambiguous object name: '${start}'`, "REVISION_AMBIGUOUS");
  const ref = m !== null && isTrackable(repo, m.ref) ? m.ref : null;
  if (follow && ref === null) throw fatal(`cannot set up tracking information; starting point '${start}' is not a branch`, "INVALID_ARGUMENT");
  const commit = commitBehind(repo, oid);
  if (commit === null) throw fatal(`not a valid branch point: '${start}'`, "OBJECT_TYPE_MISMATCH");
  return { commit, ref };
}

export interface CreateBranchOptions {
  /** Move the branch when it exists. */
  force?: boolean;
  /** Even when some work tree is on it, as `checkout -B` does with the current one. */
  inUse?: boolean;
  /** Left out: what branch.autoSetupMerge says. */
  track?: Track | undefined;
  createReflog?: boolean;
  /** Go on when the branch cannot be made to follow its starting point. */
  lenient?: boolean;
  quiet?: boolean;
}

/** Make (or with `force` reset) a branch and let it follow its starting point. Returns its short name. */
export function createBranch(repo: Repository, text: BStr, start: BStr, o: CreateBranchOptions = {}): BStr {
  const track = trackSetting(repo, o.track);
  const name = o.inUse ? branchName(repo, text) : newBranchName(repo, text, o.force);
  if (name === null) throw badBranchName(repo, `'${text}' is not a valid branch name`);
  const at = branchPoint(repo, start, o.track === "direct");
  writeBranch(repo, name, at.commit, start, o);
  if (at.ref !== null && !setUpTracking(repo, name, at.ref, track, o.quiet) && !o.lenient) throw new ExitError(1);
  return name;
}

/** What to do about tracking; complains about bad settings before anything is written. */
export function trackSetting(repo: Repository, asked: Track | undefined): Track {
  rebasesByDefault(repo.config, ".");
  return asked ?? defaultTrack(repo.config);
}

export function writeBranch(repo: Repository, name: BStr, commit: Oid, start: BStr, o: CreateBranchOptions = {}): void {
  const ref = `refs/heads/${name}`;
  const exists = repo.refs.oid(ref) !== null;
  repo.refs.update(ref, commit, exists ? undefined : null, {
    message: exists ? `branch: Reset to ${start}` : `branch: Created from ${start}`,
    ...(o.createReflog ? { createReflog: true } : {}),
  });
}
