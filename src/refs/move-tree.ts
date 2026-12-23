import type { Repository } from "../repository.js";
import { Progress } from "../util/progress.js";
import type { BStr } from "../util/bytes.js";
import type { ReflogEntry } from "./backend.js";

/** Rename all refs below one directory, with their logs, in one step. Both names end with a slash. */
export function moveRefs(repo: Repository, from: BStr, to: BStr, o: { progress: boolean }): void {
  const { refs, algo, ctx } = repo;
  const old = refs.list(from, { broken: true });
  const progress = o.progress ? Progress.delayed(ctx, "Renaming remote references", old.length) : null;
  const t = refs.transaction();
  const logs: { name: BStr; oid: BStr; entries: ReflogEntry[]; message: BStr }[] = [];
  for (const [i, r] of old.entries()) {
    const name = to + r.name.slice(from.length);
    const message = `remote: renamed ${r.name} to ${name}`;
    const log = { message, skipLog: true };
    if (r.symref !== undefined) {
      t.symrefDelete(r.name, { symref: r.symref }, log);
      t.symref(name, r.symref.startsWith(from) ? to + r.symref.slice(from.length) : r.symref, null, log);
    } else if (r.oid !== null) {
      t.delete(r.name, r.oid, { ...log, noDeref: true });
      t.create(name, r.oid, { ...log, noDeref: true, trusted: true });
    }
    if (refs.hasReflog(r.name)) logs.push({ name, oid: r.symref !== undefined ? algo.nullOid : r.oid!, entries: refs.reflog(r.name), message });
    progress?.update(i + 1);
  }
  t.commit();
  for (const l of logs) {
    refs.editReflog(l.name, () => ({ entries: l.entries, asIs: true }));
    refs.addReflog(l.name, { old: l.oid, new: l.oid, message: l.message });
  }
  progress?.stop();
}
