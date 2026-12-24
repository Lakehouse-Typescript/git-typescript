import type { Oid } from "../objects/hash.js";
import { pruneReflog } from "../refs/expire.js";
import type { Repository } from "../repository.js";
import { revisions } from "../revision/parse.js";
import type { BStr } from "../util/bytes.js";
import { ExitError, fatal, GitError } from "../util/errors.js";

/** The stash: commits that hold local changes, listed in the reflog of refs/stash. */

export const STASH = "refs/stash";

/** A stash commit taken apart. */
export interface StashEntry {
  oid: Oid;
  /** The way the user, or git, calls it. */
  name: BStr;
  /** HEAD at the time, the index and the files as trees; the untracked files if they were saved. */
  base: Oid;
  baseTree: Oid;
  indexTree: Oid;
  tree: Oid;
  untracked: Oid | null;
  /** It is named by its place in the list. */
  listed: boolean;
}

/** Plain complaint that ends the command. */
export function refuse(repo: Repository, text: string, status = 128): ExitError {
  repo.ctx.err(text + "\n");
  return new ExitError(status);
}

/** Lock the index, or complain and end the command. */
export function lockForStash(repo: Repository, status = 128): ReturnType<Repository["lockIndex"]> {
  try {
    return repo.lockIndex();
  } catch (e) {
    if (!(e instanceof GitError)) throw e;
    repo.ctx.error(e.message);
    repo.ctx.error("could not write index");
    throw new ExitError(status);
  }
}

/** Look at a commit as a stash; null when it does not look like one. */
export function openStash(repo: Repository, oid: Oid, name: BStr = oid): StashEntry | null {
  const commit = repo.peelTo(oid, "commit");
  if (commit === null) return null;
  const { parents, tree } = repo.node(commit);
  if (parents.length < 2 || parents.length > 3) return null;
  const [base, index, untracked] = parents.map((p) => repo.peelTo(p, "commit"));
  if (!base || !index || untracked === null) return null;
  return {
    oid: commit,
    name,
    base,
    baseTree: repo.node(base).tree,
    indexTree: repo.node(index).tree,
    tree,
    untracked: untracked === undefined ? null : repo.node(untracked).tree,
    listed: false,
  };
}

/** The stash that the arguments name, the newest by default. */
export function findStash(repo: Repository, words: readonly BStr[]): StashEntry {
  if (words.length > 1) throw refuse(repo, `Too many revisions specified:${words.map((w) => ` '${w}'`).join("")}`);
  const [word] = words;
  if (word === undefined && repo.refs.oid(STASH) === null) throw refuse(repo, "No stash entries found.");
  const name = word === undefined ? `${STASH}@{0}` : /^\d+$/.test(word) ? `${STASH}@{${word}}` : word;
  const oid = revisions(repo).find(name)?.oid ?? null;
  if (oid === null) {
    repo.ctx.error(`${name} is not a valid reference`, "REVISION_NOT_FOUND");
    throw new ExitError(128);
  }
  const s = openStash(repo, oid, name);
  if (!s) throw fatal(`'${name}' is not a stash-like commit`);
  const at = name.indexOf("@");
  s.listed = revisions(repo).findRef(at < 0 ? name : name.slice(0, at), { noDeref: true })?.name === STASH;
  return s;
}

/** Fails unless the stash is named by its place in the list. */
export function requireListed(repo: Repository, s: StashEntry): void {
  if (s.listed) return;
  repo.ctx.error(`'${s.name}' is not a stash reference`);
  throw new ExitError(128);
}

/** Put a commit on top of the list. */
export function storeStash(repo: Repository, oid: Oid, message: BStr): void {
  repo.refs.update(STASH, oid, undefined, { message, createReflog: true });
}

/** Take an entry off the list. */
export function dropStash(repo: Repository, s: StashEntry, quiet = false): void {
  const { ctx, refs } = repo;
  const at = /@\{(.*)\}$/.exec(s.name);
  if (!at) {
    ctx.error(`not a reflog: ${s.name}`);
    ctx.error(`${s.name}: Could not drop stash entry`);
    throw new ExitError(128);
  }
  const tip = refs.oid(STASH) ?? undefined;
  const count = refs.reflog(STASH).length;
  const newest = [...refs.reflog(STASH)].reverse();
  const place = /^\d+$/.test(at[1]!) ? Number(at[1]) : newest.findIndex((e) => e.new === s.oid);
  let i = 0;
  pruneReflog(repo, STASH, () => count - 1 - i++ === place, { rewrite: true, updateRef: true });
  // Naming the old value keeps a stash that somebody else makes just now.
  if (count <= 1) refs.delete(STASH, tip);
  if (!quiet) ctx.out(`Dropped ${s.name} (${s.oid})\n`);
}
