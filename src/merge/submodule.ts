import { firstLine } from "../commit/create.js";
import type { Oid } from "../objects/hash.js";
import type { CommitNode, Repository } from "../repository.js";
import { isAncestor, walkCommits } from "../revision/graph.js";
import { revisions } from "../revision/parse.js";
import { openSubmodule } from "../submodule/repo.js";
import { adviceOn } from "../util/advice.js";
import type { BStr } from "../util/bytes.js";

/** Two submodule commits that git could not reconcile. */
export interface SubmoduleConflict {
  path: BStr;
  /** Abbreviated commit to merge inside the submodule; null when its history is not at hand. */
  commit: BStr | null;
}
export interface SubmoduleMerge {
  /** The commit to record, or null for a conflict. */
  oid: Oid | null;
  type?: BStr;
  text?: BStr;
  conflict?: SubmoduleConflict;
}

/** Pick the submodule commit that contains both sides, if one of them does. `base` is "" when there is none. */
export function mergeSubmodule(repo: Repository, path: BStr, base: Oid, ours: Oid, theirs: Oid): SubmoduleMerge {
  const fail = (kind: BStr, why: BStr, commit: BStr | null): SubmoduleMerge => ({
    oid: null,
    type: `CONFLICT (submodule${kind})`,
    text: `Failed to merge submodule ${path}${why}`,
    conflict: { path, commit },
  });
  const sub = repo.workTree === null ? null : openSubmodule(repo, path);
  if (!sub) return fail(" not initialized", " (not checked out)", null);
  const short = revisions(sub).abbrev(theirs);
  if (base === "") return fail(" lacks merge base", " (no merge base)", short);
  if (![base, ours, theirs].every((c) => sub.odb.tryInfo(c)?.type === "commit")) return fail(" history not available", " (commits not present)", null);
  if (!isAncestor(sub, base, ours) || !isAncestor(sub, base, theirs)) return fail(" may have rewinds", " (commits don't follow merge-base)", short);
  if (isAncestor(sub, ours, theirs)) return { oid: theirs };
  if (isAncestor(sub, theirs, ours)) return { oid: ours };
  const merges = existingMerges(sub, ours, theirs).map((c) => `    ${revisions(sub).abbrev(c)} ${firstLine(sub.commit(c).message)}\n`);
  if (!merges.length) return fail("", "", short);
  const why = merges.length === 1 ? `, but a possible merge resolution exists: ${merges[0]!}` : `, but multiple possible merges exist:\n${merges.join("")}`;
  return fail(" with possible resolution", why, short);
}

/** The earliest merges on any ref that bring two commits together. */
function existingMerges(sub: Repository, a: Oid, b: Oid): Oid[] {
  const include = sub.refs.list().flatMap((r) => {
    const tip = r.oid === null ? null : sub.peelTo(r.oid, "commit");
    return tip === null ? [] : [tip];
  });
  const merges: CommitNode[] = [];
  for (const c of walkCommits(sub, { include, exclude: [a] })) if (c.parents.length > 1 && isAncestor(sub, a, c.oid) && isAncestor(sub, b, c.oid)) merges.push(c);
  return merges.filter((m) => !merges.some((x) => x !== m && isAncestor(sub, x.oid, m.oid))).sort((x, y) => x.date - y.date).map((c) => c.oid);
}

/** Tell the user how to settle submodules by hand. */
export function adviseSubmodules(repo: Repository, list: readonly SubmoduleConflict[]): void {
  if (!list.length || !adviceOn(repo.ctx, repo.config, "submoduleMergeConflict")) return;
  const steps = list.filter((s) => s.commit !== null).map((s) => ` - go to submodule (${s.path}), and either merge commit ${s.commit}\n   or update to an existing commit which has merged those changes\n`);
  repo.ctx.hint(`Recursive merging with submodules currently only supports trivial cases.
Please manually handle the merging of each conflicted submodule.
This can be accomplished with the following steps:
${steps.join("")} - come back to superproject and run:

      git add ${list.map((s) => s.path).join(" ")}

   to record the above merge or update
 - resolve any other conflicts in the superproject
 - commit the resulting index in the superproject

Disable this message with "git config set --global advice.submoduleMergeConflict false"`);
}
