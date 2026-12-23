import { createCommit, firstLine } from "../commit/create.js";
import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { fatal, GitError } from "../util/errors.js";
import type { NotesTree } from "./tree.js";

/** Move a notes ref on, provided that nobody else has in the meantime. */
export function moveNotesRef(repo: Repository, ref: BStr, to: Oid, from: Oid | null, message: BStr): void {
  try {
    repo.refs.update(ref, to, from ?? repo.algo.nullOid, { message: `notes: ${firstLine(message)}` });
  } catch (e) {
    if (!(e instanceof GitError) || e.code === "HOOK_REJECTED") throw e;
    throw fatal(`update_ref failed for ref '${ref}': ${e.message}`, e.code);
  }
}

/** Record changed notes as a new commit on their ref. */
export function commitNotes(notes: NotesTree, message: BStr): void {
  if (!notes.dirty) return;
  const { repo, tip } = notes;
  const parent = tip === null ? null : repo.peelTo(tip, "commit");
  if (tip !== null && parent === null) {
    repo.ctx.error(`Object ${tip} not a commit`);
    throw fatal(`Failed to find/parse commit ${notes.ref}`, "OBJECT_TYPE_MISMATCH");
  }
  const commit = createCommit(repo, { tree: notes.write(), parents: parent === null ? [] : [parent], message: message + "\n", sign: false });
  moveNotesRef(repo, notes.ref, commit, tip, message);
}
