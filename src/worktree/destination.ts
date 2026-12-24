import type { Oid } from "../objects/hash.js";
import { isValidRefName } from "../refs/names.js";
import type { Repository } from "../repository.js";
import { revisions } from "../revision/parse.js";
import { applyRefspecs } from "../transport/refspec.js";
import { remotesOf } from "../transport/remote.js";
import { adviceOn } from "../util/advice.js";
import type { BStr } from "../util/bytes.js";
import { fatal, GitError } from "../util/errors.js";

/** What the names given to checkout, switch and worktree add stand for. */

export interface Named {
  name: BStr;
  oid: Oid;
  /** The commit behind the object, null for a tree or blob. */
  commit: Oid | null;
  /** Short name of the local branch it is. */
  branch: BStr | null;
}

/** With `exact`, "a...b" is no commit. */
export function lookUp(repo: Repository, arg: BStr, exact = false): Named | null {
  const text = arg === "-" ? "@{-1}" : arg;
  const rev = revisions(repo);
  const oid = text === "" ? null : exact ? (rev.find(text, { want: "committish" })?.oid ?? null) : rev.findOrBase(text);
  if (oid === null) return null;
  const name = text === "@" ? "HEAD" : (rev.expandBranch(text, { local: true }) ?? text);
  const ref = `refs/heads/${name}`;
  const tip = isValidRefName(ref) ? repo.refs.oid(ref) : null;
  if (tip !== null) return { name, oid: tip, commit: (repo.odb.typeOf(tip) ?? "commit") === "commit" ? tip : null, branch: name };
  return { name, oid, commit: repo.peelTo(oid, "commit"), branch: null };
}

/**
 * The remote-tracking branch that a name without a local branch may mean, in
 * full. Null when no remote has one; several are an error.
 */
export function guessRemoteBranch(repo: Repository, name: BStr, command: string): BStr | null {
  const preferred = repo.config.get("checkout.defaultremote");
  const found: { remote: BStr; ref: BStr }[] = [];
  for (const r of remotesOf(repo).all()) {
    const to = applyRefspecs(r.fetchSpecs, `refs/heads/${name}`);
    if (to && isValidRefName(to.dst) && lookUp(repo, to.dst, true) !== null) found.push({ remote: r.name, ref: to.dst });
  }
  const best = found.length === 1 ? found[0] : found.find((f) => f.remote === preferred);
  if (best || found.length === 0) return best?.ref ?? null;
  const list = found.map((f) => `  ${f.remote}\n`).join("");
  if (adviceOn(repo.ctx, repo.config, "checkoutAmbiguousRemoteBranchName")) {
    repo.ctx.hint(`Branch name '${name}' appears in multiple remotes:
${list}If you meant to check out a remote tracking branch on <remote>,
you can do so by fully qualifying the name with the --track option:

    git ${command} --track <remote>/${name}

If you'd like to always have checkouts of an ambiguous name prefer
one remote, e.g. the 'origin' remote, consider setting
checkout.defaultRemote=origin in your config.`);
  }
  throw new GitError("REVISION_AMBIGUOUS", `'${name}' matched multiple (${found.length}) remote tracking branches`);
}

/** Name for the local side of a remote-tracking branch: what follows the remote. */
export function localNameFor(ref: BStr): BStr | null {
  const short = ref.replace(/^refs\//, "").replace(/^remotes\//, "");
  const slash = short.indexOf("/");
  return slash < 0 || slash === short.length - 1 ? null : short.slice(slash + 1);
}

/** The error for a commit where only a branch will do. */
export function notABranch(repo: Repository, at: Named): GitError {
  const ref = revisions(repo).findRef(at.name)?.ref ?? null;
  let what: BStr;
  if (ref === null) what = `commit '${at.name}'`;
  else if (ref.startsWith("refs/tags/")) what = `tag '${ref.slice(10)}'`;
  else if (ref.startsWith("refs/remotes/")) what = `remote branch '${ref.slice(13)}'`;
  else what = `'${repo.refs.resolve(ref)?.name ?? ref}'`;
  const advice = adviceOn(repo.ctx, repo.config, "suggestDetachingHead") ? "If you want to detach HEAD at the commit, try again with the --detach option." : null;
  return new GitError("INVALID_ARGUMENT", `a branch is expected, got ${what}`, { advice });
}

/** The commit of a name that has to have one. */
export function commitOf(at: Named): Oid {
  if (at.commit === null) throw fatal(`Cannot switch branch to a non-commit '${at.name}'`, "OBJECT_TYPE_MISMATCH");
  return at.commit;
}
