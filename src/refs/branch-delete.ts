import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { isAncestor } from "../revision/graph.js";
import { revisions } from "../revision/parse.js";
import { applyRefspecs } from "../transport/refspec.js";
import { remotesOf } from "../transport/remote.js";
import { branchesInUse, busyWith, worktreeUsing } from "../worktree/linked.js";
import { advise } from "../util/advice.js";
import type { BStr } from "../util/bytes.js";
import { fatal, GitError } from "../util/errors.js";
import type { RawRef } from "./backend.js";
import { commitBehind } from "./item.js";
import { refMatcher } from "./filter.js";
import { isValidRefName } from "./names.js";
import { shortBranch } from "./tracking.js";
import { upstreamMatcher } from "./forked.js";

export interface DeleteBranchOptions {
  /** Remote-tracking branches, which are never checked for unmerged work. */
  remote?: boolean;
  /** Also branches with work that is nowhere else. */
  force?: boolean;
  quiet?: boolean;
}

interface Doomed {
  name: BStr;
  ref: BStr;
  raw: RawRef;
}

/** Delete branches together with their logs and settings. Returns whether all of them could be. */
export function deleteBranches(repo: Repository, names: readonly BStr[], o: DeleteBranchOptions = {}): boolean {
  const { ctx } = repo;
  const prefix = o.remote ? "refs/remotes/" : "refs/heads/";
  const doomed: Doomed[] = [];
  let ok = true;
  const refuse = (msg: BStr): void => {
    ctx.error(msg);
    ok = false;
  };
  for (const text of names) {
    const name = revisions(repo).expandBranch(text, o.remote ? { remote: true } : { local: true }) ?? text;
    const ref = prefix + name;
    if (!o.remote) {
      const w = worktreeUsing(repo, ref);
      if (w) {
        const purpose = w.branch !== ref && busyWith(repo, w, ref) === "bisect" ? " for bisect" : "";
        refuse(`cannot delete branch '${name}' used by worktree at '${w.path}'${purpose}`);
        continue;
      }
    }
    const raw = text === "" ? null : look(repo, ref);
    if (raw === null) {
      if (o.remote) refuse(`remote-tracking branch '${name}' not found`);
      else refuse(look(repo, `refs/remotes/${name}`) ? `branch '${name}' not found.\nDid you forget --remote?` : `branch '${name}' not found`);
      continue;
    }
    if (!o.remote && !o.force && raw.oid !== undefined && isValidRefName(ref)) {
      const commit = commitBehind(repo, raw.oid);
      if (commit === null) {
        refuse(`couldn't look up commit object for '${ref}'`);
        continue;
      }
      if (!isMerged(repo, name, commit)) {
        refuse(`the branch '${name}' is not fully merged`);
        advise(ctx, repo.config, "forceDeleteBranch", `If you are sure you want to delete it, run 'git branch -D ${name}'`);
        continue;
      }
    }
    if (!doomed.some((d) => d.ref === ref)) doomed.push({ name, ref, raw });
  }
  const gone = dropRefs(repo, doomed);
  for (const d of gone) {
    if (!o.quiet) ctx.out(`Deleted ${o.remote ? "remote-tracking " : ""}branch ${d.name} (was ${d.raw.symref ?? (isValidRefName(d.ref) ? revisions(repo).abbrev(d.raw.oid!) : "broken")}).\n`);
    if (!o.remote) dropSettings(repo, d.name);
  }
  if (gone.length && !o.remote) repo.reloadConfig();
  return ok && gone.length === doomed.length;
}

function look(repo: Repository, ref: BStr): RawRef | null {
  try {
    return repo.refs.readRaw(ref);
  } catch (e) {
    if (e instanceof GitError) return null;
    throw e;
  }
}

function dropRefs(repo: Repository, doomed: Doomed[]): Doomed[] {
  if (doomed.length === 0) return [];
  const t = repo.refs.transaction();
  for (const d of doomed) t.delete(d.ref, undefined, { noDeref: true });
  try {
    t.commit();
    return doomed;
  } catch (e) {
    if (!(e instanceof GitError) || e.code === "HOOK_REJECTED") throw e;
    repo.ctx.error(`could not delete reference${doomed.length > 1 ? "s" : ` ${doomed[0]!.ref}`}: ${e.message}`);
    return [];
  }
}

function dropSettings(repo: Repository, name: BStr): void {
  try {
    repo.configFile.renameSection(`branch.${name}`, null);
  } catch (e) {
    if (!(e instanceof GitError)) throw e;
    repo.ctx.error(e.message.replace(/: [^:]*$/, ""));
    repo.ctx.warning("update of config-file failed");
  }
}

/** Whether the upstream of a branch, or HEAD when it has none, contains it. */
function isMerged(repo: Repository, name: BStr, commit: Oid): boolean {
  const { ctx } = repo;
  const up = revisions(repo).tryUpstream(name);
  const upCommit = up === null ? null : repo.refs.oid(up);
  const head = repo.head();
  const inHead = (): boolean => head !== null && isAncestor(repo, commit, head);
  if (up === null || upCommit === null) return inHead();
  const merged = isAncestor(repo, commit, upCommit);
  if (up !== repo.headRef() && merged !== inHead()) {
    if (merged) ctx.warning(`deleting branch '${name}' that has been merged to\n         '${up}', but not yet merged to HEAD`);
    else ctx.warning(`not deleting branch '${name}' that is not yet merged to\n         '${up}', even though it is merged to HEAD`);
  }
  return merged;
}

/** Delete branches whose upstream matches a pattern and already has all their work. */
export function deleteMerged(repo: Repository, upstreams: readonly BStr[], patterns: readonly BStr[], o: { quiet?: boolean; dryRun?: boolean } = {}): boolean {
  const { ctx, refs, config } = repo;
  const wanted = upstreamMatcher(repo, upstreams);
  const chosen = patterns.length ? refMatcher(patterns, { short: true }) : (): boolean => true;
  const rev = revisions(repo);
  const branches = refs.list("refs/heads/").map((r) => ({ ref: r.name, name: shortBranch(r.name), oid: r.oid!, up: rev.tryUpstream(shortBranch(r.name)) }));
  const used = branchesInUse(repo);
  const merged = new Map<BStr, Oid>();
  for (const b of branches) {
    if (b.up === null || !wanted(b.up) || !chosen(b.ref) || used.has(b.ref)) continue;
    const top = refs.oid(b.up);
    if (top === null || pushesTo(repo, b.name) === b.up || !isAncestor(repo, b.oid, top)) continue;
    if (config.bool(`branch.${b.name}.deletemerged`, true)) merged.set(b.ref, b.oid);
    else if (!o.quiet) ctx.err(`Skipping '${b.name}' (branch.${b.name}.deleteMerged is false)\n`);
  }
  const kept = new Set<BStr>();
  for (const b of branches) if (b.up !== null && !merged.has(b.ref) && merged.has(b.up)) kept.add(b.up);
  const doomed = [...merged.keys()].filter((r) => !kept.has(r));
  if (o.dryRun) {
    if (!o.quiet) for (const r of doomed) ctx.out(`Would delete branch ${shortBranch(r)} (was ${rev.abbrev(merged.get(r)!)}).\n`);
    return true;
  }
  if (!doomed.length) return true;
  const ok = deleteBranches(repo, doomed.map(shortBranch), { force: true, quiet: o.quiet ?? false });
  for (const b of branches) {
    if (!kept.has(b.ref) || !doomed.includes(b.up!)) continue;
    for (const key of ["remote", "merge"]) repo.configFile.unset(`branch.${b.name}.${key}`);
  }
  repo.reloadConfig();
  return ok;
}

/** Remote-tracking branch that pushing a branch to the remote it is fetched from would move. */
function pushesTo(repo: Repository, name: BStr): BStr | null {
  const all = remotesOf(repo);
  const remote = all.known(all.branch(name).remote ?? "");
  if (!remote) return null;
  const ref = `refs/heads/${name}`;
  const specs = remote.pushSpecs;
  const to = specs.length ? applyRefspecs(specs, ref) : { dst: ref };
  if (to === null) return null;
  return applyRefspecs(remote.fetchSpecs, to.dst === "" ? ref : to.dst)?.dst || null;
}
