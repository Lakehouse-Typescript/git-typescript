import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { revisions } from "../revision/parse.js";
import type { BStr } from "../util/bytes.js";
import type { SmudgeMeta } from "./convert.js";

/** What filters are told about the files of the commit that is checked out. */
export function originOfHead(repo: Repository): SmudgeMeta {
  const treeish = repo.head();
  const ref = repo.headRef();
  if (treeish === null) return {};
  return ref === null ? { treeish } : { ref, treeish };
}

/** What filters are told about files taken from a commit or tree the user calls `name`. */
export function originOf(repo: Repository, name: BStr | null, treeish: Oid): SmudgeMeta {
  const ref = name === null ? undefined : revisions(repo).findRef(name)?.ref;
  return ref?.startsWith("refs/") ? { ref, treeish } : { treeish };
}
