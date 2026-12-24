import { parseTag } from "../objects/commit.js";
import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { RefShortener } from "../refs/shorten.js";
import { revisions } from "../revision/parse.js";
import { bin, type BStr } from "../util/bytes.js";
import { ExitError, fatal, strerror } from "../util/errors.js";

/** What the user asked to merge. */
export interface MergeSource {
  /** The object as named, which can be a tag. */
  named: Oid;
  commit: Oid;
  /** As typed; an id for what comes from FETCH_HEAD. */
  name: BStr;
  /** A line in the format of FETCH_HEAD, for the message. */
  line: BStr;
  /** Set for an annotated tag that is not where tags belong. */
  strayTag: boolean;
}

/** Find what a name stands for, or null when it is no commit. */
export function mergeSource(repo: Repository, name: BStr): MergeSource | null {
  const revs = revisions(repo);
  const found = revs.find(name);
  const commit = found && repo.peelTo(found.oid, "commit");
  if (!found || commit === null) {
    if (found) {
      const type = repo.odb.typeOf(repo.peelTag(found.oid) ?? found.oid);
      if (type !== null) repo.ctx.error(`${name}: expected commit type, but the object dereferences to ${type} type`);
    }
    return null;
  }
  const isTag = repo.odb.info(found.oid).type === "tag";
  const ref = revs.findRef(name)?.name ?? null;
  return { named: found.oid, commit, name, line: `${found.oid}\t\t${describe(repo, name, ref, isTag)}\n`, strayTag: isStray(repo, found.oid) };
}

function isStray(repo: Repository, oid: Oid): boolean {
  if (repo.odb.info(oid).type !== "tag") return false;
  return repo.refs.oid(`refs/tags/${parseTag(repo.odb.read(oid, "tag").data, oid).tag}`) !== oid;
}

/** "branch 'x' of ." and so on. */
function describe(repo: Repository, name: BStr, ref: BStr | null, isTag: boolean): BStr {
  const shown = shorthand(repo, name);
  if (ref?.startsWith("refs/heads/")) return `branch '${shown}' of .`;
  if (ref?.startsWith("refs/tags/") || (isTag && !ref?.startsWith("refs/remotes/"))) return `tag '${shown}' of .`;
  if (ref?.startsWith("refs/remotes/")) return `remote-tracking branch '${shown}' of .`;
  const early = /^(.+?)(?:~(\d+)|(\^+))$/.exec(shown);
  if (early) {
    const [, base, back] = early as unknown as [BStr, BStr, BStr | undefined];
    if (revisions(repo).findRef(base)?.name.startsWith("refs/heads/")) return `branch '${base}'${back !== undefined && Number(back) === 0 ? "" : " (early part)"} of .`;
  }
  return `commit '${shown}'`;
}

/** Resolve @{-1}, @{upstream} and the like for display: local branches short, remote ones without "refs/remotes/". */
function shorthand(repo: Repository, name: BStr): BStr {
  if (!name.includes("@{")) return name;
  return (revisions(repo).expandBranch(name) ?? name).replace(/^refs\/(heads|remotes)\//, "");
}

/** Everything the last fetch marked for merging. */
export function fetchedSources(repo: Repository): MergeSource[] {
  const { ctx } = repo;
  const shown = repo.shownGitPath("FETCH_HEAD");
  let text: BStr;
  try {
    text = bin(ctx.fs.readFile(repo.gitPath("FETCH_HEAD")));
  } catch (e) {
    throw fatal(`could not open '${shown}' for reading: ${strerror(e)}`);
  }
  const out: MergeSource[] = [];
  for (const line of text.split("\n")) {
    if (line === "") continue;
    const oid = line.slice(0, repo.algo.hexsz);
    if (line.slice(oid.length).startsWith("\tnot-for-merge\t")) continue;
    const commit = /^[0-9a-f]+$/.test(oid) && oid.length === repo.algo.hexsz ? repo.peelTo(oid, "commit") : null;
    if (commit === null) throw fatal(`not something we can merge in ${shown}: ${line}`);
    out.push({ named: oid, commit, name: oid, line: line + "\n", strayTag: isStray(repo, oid) });
  }
  return out;
}

/** The tracking refs of what the current branch follows, for a merge without arguments. */
export function upstreamNames(repo: Repository): BStr[] {
  const { config } = repo;
  const head = repo.headRef();
  if (!head?.startsWith("refs/heads/")) throw fatal("No current branch.");
  const branch = head.slice(11);
  const remote = config.get(`branch.${branch}.remote`);
  if (remote === null) throw fatal("No remote for the current branch.");
  const merge = config.list(`branch.${branch}.merge`);
  if (!merge.length) throw fatal("No default upstream defined for the current branch.");
  return merge.map((m) => {
    const t = revisions(repo).tracking(remote, m);
    if (t === null) throw fatal(`No remote-tracking branch for ${m} from ${remote}`);
    return t;
  });
}

/** For names that nothing is known about: remote-tracking branches called the same may have been meant. */
export function notMergeable(repo: Repository, command: BStr, name: BStr): ExitError {
  const { ctx, refs } = repo;
  const short = new RefShortener(refs);
  const alike = refs.list("refs/remotes/").filter((r) => baseOf(r.name) === name).map((r) => `\t${short.shorten(r.name)}\n`);
  const guess = alike.length ? `\nDid you mean ${alike.length > 1 ? "one of these" : "this"}?\n${alike.join("")}` : "";
  ctx.because("REVISION_NOT_FOUND");
  ctx.err(`${command}: ${name} - not something we can merge\n${guess}`);
  return new ExitError(1);
}

const baseOf = (ref: BStr): BStr => ref.slice(ref.lastIndexOf("/") + 1);
