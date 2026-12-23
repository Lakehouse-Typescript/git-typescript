import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";

/** Bring `theirs` to the shape of `ours`, for merging a project that lives in a subdirectory. */
export function shiftTree(_repo: Repository, _ours: Oid, theirs: Oid, _where: BStr): Oid {
  return theirs;
}
