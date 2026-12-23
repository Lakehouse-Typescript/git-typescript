import { createCommit } from "../commit/create.js";
import { parseCommit } from "../objects/commit.js";
import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { revisions } from "../revision/parse.js";
import type { BStr } from "../util/bytes.js";
import { ExitError } from "../util/errors.js";
import { openStash, STASH, storeStash, type StashEntry } from "./entry.js";

/**
 * Stashes as a chain of commits that can be fetched and pushed. Each link has
 * the previous link and a stash as parents; the first one is always the same.
 */

const PREFIX = "git stash: ";
const ROOT = "git stash <git@stash> 1000684800 +0000";

const complain = (repo: Repository, text: string): ExitError => {
  repo.ctx.error(text);
  return new ExitError(128);
};

/** Make the chain, newest stash first in the list. Returns its last link. */
export function exportStashes(repo: Repository, words: readonly BStr[]): Oid {
  const count = repo.refs.oid(STASH) === null ? 0 : repo.refs.reflog(STASH).length;
  const names = words.length ? words : Array.from({ length: count }, (_, i) => String(i));
  const stashes = names.map((w): StashEntry => {
    const name = /^\d+$/.test(w) ? `${STASH}@{${w}}` : w;
    const oid = findQuietly(repo, name);
    if (oid === null) throw complain(repo, `unable to find stash entry ${w}`);
    const s = openStash(repo, oid, name);
    if (!s) throw complain(repo, `${w} does not look like a stash commit`);
    return s;
  });
  const tree = repo.algo.emptyTree;
  repo.odb.write("tree", new Uint8Array(0));
  let last = createCommit(repo, { tree, parents: [], message: "", author: ROOT, committer: ROOT, sign: false });
  for (const s of stashes.reverse()) {
    const { author, committer, message } = parseCommit(repo.odb.read(s.oid).data, s.oid);
    last = createCommit(repo, { tree, parents: [last, s.oid], message: `${PREFIX}${message}\n`, author, committer, sign: false });
  }
  return last;
}

function findQuietly(repo: Repository, name: BStr): Oid | null {
  try {
    return revisions(repo).find(name)?.oid ?? null;
  } catch {
    return null;
  }
}

/** Put the stashes of a chain on top of the list. */
export function importStashes(repo: Repository, name: BStr): void {
  const found = revisions(repo).find(name);
  if (!found) throw complain(repo, `not a valid revision: ${name}`);
  let link = repo.peelTo(found.oid, "commit");
  if (link === null) {
    repo.ctx.error(`object ${found.oid} is a ${repo.odb.typeOf(found.oid)}, not a commit`);
    throw complain(repo, `not a commit: ${name}`);
  }
  const stashes: Oid[] = [];
  for (;;) {
    const { parents, message, author, tree } = parseCommit(repo.odb.read(link).data, link);
    if (parents.length === 0 && tree === repo.algo.emptyTree) {
      if (author !== ROOT || message !== "") throw complain(repo, `found root commit ${link} with invalid data`);
      break;
    }
    const stash: Oid | undefined = parents.length === 2 && tree === repo.algo.emptyTree ? parents[1] : undefined;
    if (stash === undefined) throw complain(repo, `${link} is not a valid exported stash commit`);
    if (!message.startsWith(PREFIX)) throw complain(repo, `found stash commit ${link} without expected prefix`);
    if (!openStash(repo, stash)) throw complain(repo, `${link} is not a valid exported stash commit`);
    stashes.push(stash);
    link = parents[0]!;
  }
  for (const oid of stashes.reverse()) storeStash(repo, oid, parseCommit(repo.odb.read(oid).data, oid).message);
}
