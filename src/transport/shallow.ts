import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { walkCommits } from "../revision/graph.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { removeFile } from "../util/fsutil.js";
import { LockFile } from "../util/lock.js";
import { TempFile } from "../util/tempfile.js";
import { hungUp, type PacketReader } from "./pktline.js";

/** Histories that end early: the commits listed in the shallow file have parents that nobody has here. */

export const shallowText = (oids: Iterable<Oid>): BStr => [...oids].map((x) => x + "\n").join("");

/** Which commits become ends of history, and which are no longer. */
export interface ShallowLines {
  shallow: Oid[];
  unshallow: Oid[];
}

/** Read `shallow` and `unshallow` lines up to a marker. */
export async function readShallowLines(reader: PacketReader): Promise<ShallowLines & { mark: string }> {
  const out: ShallowLines = { shallow: [], unshallow: [] };
  for (;;) {
    const l = await reader.line();
    if (l.mark === "eof") throw hungUp();
    if (l.text === null) return { ...out, mark: l.mark! };
    const m = /^(shallow|unshallow) ([0-9a-f]+)$/.exec(l.text);
    if (!m) throw fatal(`expected shallow/unshallow, got ${l.text}`, "PROTOCOL_ERROR");
    out[m[1] as "shallow" | "unshallow"].push(m[2]!);
  }
}

/** New ends of history, written down but not yet in force. */
export class ShallowChange {
  readonly view: Repository;
  private constructor(
    private readonly repo: Repository,
    private readonly lock: LockFile,
    private readonly ends: ReadonlySet<Oid>,
  ) {
    this.view = repo.withEnv({ GIT_SHALLOW_FILE: lock.lockPath });
  }

  static begin(repo: Repository, change: ShallowLines): ShallowChange {
    const lock = LockFile.take(repo.ctx, repo.shallowPath);
    repo.resetGrafts();
    const ends = new Set(repo.shallow);
    for (const o of change.unshallow) {
      if (!repo.odb.has(o, true)) throw fatal(`object not found: unshallow ${o}`, "PROTOCOL_ERROR");
      if (!ends.delete(o)) throw fatal(`no shallow found: unshallow ${o}`, "PROTOCOL_ERROR");
    }
    for (const o of change.shallow) ends.add(o);
    lock.write(shallowText([...ends].sort()));
    lock.closeFile();
    return new ShallowChange(repo, lock, ends);
  }

  /** File with the new ends, "" when there are none. */
  get path(): BStr {
    return this.ends.size ? this.lock.lockPath : "";
  }

  commit(): void {
    if (this.ends.size) this.lock.commit();
    else {
      removeFile(this.repo.ctx.fs, this.repo.shallowPath);
      this.lock.rollback();
    }
    this.view.close();
    this.repo.resetGrafts();
  }

  abort(): void {
    this.lock.rollback();
    this.view.close();
    this.repo.resetGrafts();
  }
}

/** The ends of our history with more of them, as a temporary file. */
export function extendedShallow(repo: Repository, more: Iterable<Oid>): TempFile {
  return TempFile.create(repo.ctx, "shallow_", shallowText(new Set([...repo.shallow, ...more])), repo.commonDir);
}

/** Add ends of history for good. */
export function addShallow(repo: Repository, more: readonly Oid[]): void {
  if (more.length) ShallowChange.begin(repo, { shallow: [...more], unshallow: [] }).commit();
}

/** Leave out commits that our refs reach: their parents are here. */
function dropOwn(repo: Repository, cut: Set<Oid>): void {
  const here = new Set([...cut].filter((c) => repo.odb.has(c, true)));
  if (!here.size) return;
  const tips = repo.refs.list().flatMap((r) => (r.oid !== null && repo.odb.has(r.oid) ? (repo.peelTo(r.oid, "commit") ?? []) : []));
  for (const n of walkCommits(repo, { include: tips, exclude: [] })) {
    if (!here.delete(n.oid)) continue;
    cut.delete(n.oid);
    if (!here.size) return;
  }
}

/**
 * Which of the other side's ends of history each item would make ends of ours,
 * when `idOf` gives what it points at. Items that need none are left out.
 */
export function newRoots<T>(repo: Repository, items: Iterable<T>, idOf: (item: T) => Oid | null, theirs: readonly Oid[]): Map<T, Oid[]> {
  const out = new Map<T, Oid[]>();
  const cut = new Set(theirs.filter((s) => !repo.shallow.has(s)));
  dropOwn(repo, cut);
  if (!cut.size) return out;
  const file = extendedShallow(repo, cut);
  try {
    const view = repo.withEnv({ GIT_SHALLOW_FILE: file.path });
    const commits = (oid: Oid): Oid[] => {
      const c = view.odb.has(oid) ? view.peelTo(oid, "commit") : null;
      return c !== null && view.tryNode(c) ? [c] : [];
    };
    const known = view.refs.list().flatMap((r) => commits(r.oid!));
    for (const item of items) {
      const oid = idOf(item);
      if (oid === null) continue;
      const roots: Oid[] = [];
      for (const n of walkCommits(view, { include: commits(oid), exclude: known })) if (cut.has(n.oid)) roots.push(n.oid);
      if (roots.length) out.set(item, roots);
    }
  } finally {
    file.remove();
  }
  return out;
}

/** Stop when the server's history is incomplete and that is not acceptable. */
export function refuseShallow(o: { rejectShallow?: boolean }): void {
  if (o.rejectShallow) throw fatal("source repository is shallow, reject to clone.", "REMOTE_ERROR");
}
