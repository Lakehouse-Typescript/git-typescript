import type { Oid } from "../objects/hash.js";
import { Repository } from "../repository.js";
import { walkCommits } from "../revision/graph.js";
import type { BStr } from "../util/bytes.js";
import { LockFile } from "../util/lock.js";
import { TempFile } from "../util/tempfile.js";
import { isDelete, type PushCommand } from "./push-commands.js";

/** Pushes from shallow clones: history that ends at commits whose parents we do not have either. */

const lines = (oids: Iterable<Oid>): BStr => [...oids].map((x) => x + "\n").join("");

/**
 * Which of the client's `shallow` commits each command would make the end of
 * history here. Commands that need none are left out.
 */
export function newRoots(repo: Repository, commands: readonly PushCommand[], shallow: readonly Oid[]): Map<PushCommand, Oid[]> {
  const out = new Map<PushCommand, Oid[]>();
  const cut = new Set(shallow.filter((s) => !repo.shallow.has(s)));
  if (!cut.size) return out;
  const file = TempFile.create(repo.ctx, "shallow_", lines([...repo.shallow, ...cut]), repo.commonDir);
  try {
    const view = repo.withEnv({ GIT_SHALLOW_FILE: file.path });
    const commits = (oid: Oid): Oid[] => {
      const c = view.odb.has(oid) ? view.peelTo(oid, "commit") : null;
      return c !== null && view.tryNode(c) ? [c] : [];
    };
    const known = view.refs.list().flatMap((r) => commits(r.oid!));
    for (const c of commands) {
      if (c.problem !== null || isDelete(c)) continue;
      const roots: Oid[] = [];
      for (const n of walkCommits(view, { include: commits(c.new), exclude: known })) if (cut.has(n.oid)) roots.push(n.oid);
      if (roots.length) out.set(c, roots);
    }
  } finally {
    file.remove();
  }
  return out;
}

/** The shallow file with more commits, as a temporary file. */
export function extendedShallow(repo: Repository, roots: readonly Oid[]): TempFile {
  return TempFile.create(repo.ctx, "shallow_", lines(new Set([...repo.shallow, ...roots])), repo.commonDir);
}

export function addShallow(repo: Repository, roots: readonly Oid[]): void {
  const lock = LockFile.take(repo.ctx, repo.shallowPath, { shown: repo.show(repo.shallowPath) });
  repo.resetGrafts();
  lock.write(lines(new Set([...repo.shallow, ...roots])));
  lock.commit();
  repo.resetGrafts();
}
