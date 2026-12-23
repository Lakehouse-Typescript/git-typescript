import type { Repository } from "../repository.js";
import { aheadBehind } from "../revision/graph.js";
import { RefShortener } from "../refs/shorten.js";
import { revisions } from "../revision/parse.js";
import type { BStr } from "../util/bytes.js";
import { adviceOn } from "../util/advice.js";
import { GitError } from "../util/errors.js";

/** How a local branch relates to the branches it follows. */

export interface Tracking {
  /** Full name of the remote-tracking (or local) ref. */
  ref: BStr;
  /** The ref does not exist any more. */
  gone: boolean;
  ahead: number;
  behind: number;
  /** Counts are not known, only whether the two are the same commit. */
  uncounted: boolean;
  same: boolean;
}

/** What people read as the name of a followed ref. */
export const shortTracked = (repo: Repository, ref: BStr): BStr => new RefShortener(repo.refs, repo.config.bool("core.warnambiguousrefs", true)).shorten(ref);

/** Compare `branch` (short name) with a ref. */
export function compareWith(repo: Repository, branch: BStr, ref: BStr, counts = true): Tracking {
  const t: Tracking = { ref, gone: false, ahead: 0, behind: 0, uncounted: false, same: false };
  const mine = repo.refs.oid("refs/heads/" + branch);
  // branch.<name>.merge with the remote "." can hold a short name.
  const theirs = revisions(repo).findRef(ref)?.oid;
  const a = mine && repo.peelTo(mine, "commit");
  const b = theirs && repo.peelTo(theirs, "commit");
  if (!a || !b) return { ...t, gone: true };
  if (a === b) return { ...t, same: true };
  if (!counts) return { ...t, uncounted: true };
  return { ...t, ...aheadBehind(repo, a, b) };
}

/** Relation to the configured upstream, even of an unborn branch; null when none is configured. */
export function trackingOf(repo: Repository, branch: BStr, counts = true): Tracking | null {
  let ref: BStr;
  try {
    ref = revisions(repo).configuredUpstream(branch);
  } catch (e) {
    if (e instanceof GitError) return null;
    throw e;
  }
  return compareWith(repo, branch, ref, counts);
}

const commits = (n: number): string => (n === 1 ? "commit" : "commits");

/** The sentences `git status` and `git checkout` print about a branch; "" when there is nothing to compare with. */
export function describeTracking(repo: Repository, branch: BStr, o: { counts?: boolean; divergenceAdvice?: boolean } = {}): BStr {
  const rev = revisions(repo);
  const upstream = rev.tryUpstream(branch);
  let push: BStr | null = null;
  let pushKnown = false;
  const pushRef = (): BStr | null => {
    if (!pushKnown) {
      pushKnown = true;
      try {
        push = rev.push(branch);
      } catch {
        push = null;
      }
    }
    return push;
  };
  const wanted = repo.config.get("status.comparebranches");
  const refs: BStr[] = [];
  for (const w of wanted === null ? ["@{upstream}"] : wanted.split(" ")) {
    if (w === "") continue;
    const low = w.toLowerCase();
    let ref: BStr | null = null;
    if (low === "@{upstream}" || low === "@{u}") ref = upstream;
    else if (low === "@{push}") ref = pushRef();
    else repo.ctx.warning(`ignoring value '${w}' for status.compareBranches, only @{upstream} and @{push} are supported`);
    if (ref !== null && !refs.includes(ref)) refs.push(ref);
  }
  const hints = adviceOn(repo.ctx, repo.config, "statusHints");
  const parts: BStr[] = [];
  for (const ref of refs) {
    const t = compareWith(repo, branch, ref, o.counts ?? true);
    const isUpstream = ref === upstream;
    if (t.gone && !isUpstream) continue;
    const isPush = wanted === null || refs.length === 1 || ref === pushRef();
    parts.push(sentence(repo, t, { hints, isUpstream, isPush, divergence: (o.divergenceAdvice ?? true) && isUpstream }));
  }
  return parts.join("\n");
}

function sentence(repo: Repository, t: Tracking, o: { hints: boolean; isUpstream: boolean; isPush: boolean; divergence: boolean }): BStr {
  const name = shortTracked(repo, t.ref);
  const hint = (on: boolean, text: BStr): BStr => (o.hints && on ? `  (${text})\n` : "");
  if (t.gone) return `Your branch is based on '${name}', but the upstream is gone.\n` + hint(true, 'use "git branch --unset-upstream" to fixup');
  if (t.same) return `Your branch is up to date with '${name}'.\n`;
  if (t.uncounted) return `Your branch and '${name}' refer to different commits.\n` + hint(o.isPush, 'use "git status --ahead-behind" for details');
  if (t.behind === 0) return `Your branch is ahead of '${name}' by ${t.ahead} ${commits(t.ahead)}.\n` + hint(o.isPush, 'use "git push" to publish your local commits');
  if (t.ahead === 0) {
    const m = /^refs\/remotes\/([^/]+)\/([^]+)$/.exec(t.ref);
    const pull = o.isUpstream ? "git pull" : m && repo.config.has(`remote.${m[1]}.url`) ? `git pull ${m[1]} ${m[2]}` : null;
    return `Your branch is behind '${name}' by ${t.behind} ${commits(t.behind)}, and can be fast-forwarded.\n` + hint(pull !== null, `use "${pull}" to update your local branch`);
  }
  return `Your branch and '${name}' have diverged,\nand have ${t.ahead} and ${t.behind} different commits each, respectively.\n` + hint(o.divergence, 'use "git pull" if you want to integrate the remote branch with yours');
}
