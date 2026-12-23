import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { revisions } from "./parse.js";

export interface Detached {
  /** Tag, remote-tracking branch, full ref name or abbreviated commit that was checked out. */
  name: BStr;
  /** HEAD is still there. */
  at: boolean;
}

/** What a detached HEAD was last detached at, from its reflog. */
export function detachedAt(repo: Repository): Detached | null {
  const log = repo.refs.reflog("HEAD");
  for (let i = log.length - 1; i >= 0; i--) {
    const e = log[i]!;
    if (!e.message.startsWith("checkout: moving from ")) continue;
    const target = e.message.slice(e.message.lastIndexOf(" to ") + 4);
    const rev = revisions(repo);
    const m = rev.findRef(target, { noDeref: true });
    const same = m !== null && m.count === 1 && m.ref.startsWith("refs/") && (m.oid === e.new || repo.peelTo(m.oid, "commit") === e.new);
    return { name: same ? m.ref.replace(/^refs\/(tags|remotes)\//, "") : rev.abbrev(e.new), at: repo.head() === e.new };
  }
  return null;
}
