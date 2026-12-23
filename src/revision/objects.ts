import type { ObjectType, Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { pending } from "../util/pending.js";

export interface ListedObject {
  oid: Oid;
  type: ObjectType;
  /** Path it was found at, "" for commits, tags and root trees. */
  path: BStr;
}
export interface ObjectListOptions {
  include: readonly Oid[];
  exclude?: readonly Oid[];
  /** A `--filter` specification. */
  filter?: BStr | null;
  /** Skip objects the repository does not have instead of failing. */
  missing?: (oid: Oid) => boolean;
}
/** Objects reachable from `include` and not from `exclude`: commits first, then what they hold. */
export function listObjects(_repo: Repository, _o: ObjectListOptions): Generator<ListedObject> {
  return pending("object listing");
}
