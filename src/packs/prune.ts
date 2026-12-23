import type { ObjectType, Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { fatal, type GitError } from "../util/errors.js";
import { readDirOrEmpty, removeTree } from "../util/fsutil.js";
import { LockFile } from "../util/lock.js";
import { Progress } from "../util/progress.js";
import { Reach } from "./reach.js";
import { autostashRoots, indexRoots, reflogRoots, refRoots } from "./roots.js";
import { objectTimes, recentObjects } from "./stray.js";

export interface PruneOptions {
  dryRun?: boolean;
  quiet?: boolean;
}

/** Remove loose objects that some pack has as well. */
export function prunePackedObjects(repo: Repository, o: PruneOptions = {}): void {
  const { ctx, odb } = repo;
  odb.refresh();
  const bar = o.quiet ? null : Progress.delayed(ctx, "Removing duplicate objects", 256);
  let last = "";
  const next = (two: string): void => {
    if (!o.dryRun) dropEmpty(repo, last);
    last = two;
  };
  for (const { oid, path } of odb.looseObjects()) {
    const two = oid.slice(0, 2);
    if (two !== last) {
      next(two);
      bar?.update(parseInt(two, 16) + 1);
    }
    if (!odb.findPacked(oid)) continue;
    if (o.dryRun) ctx.out(`rm -f ${odb.shown(path)}\n`);
    else ctx.fs.unlink(path);
  }
  next("");
  bar?.update(256);
  bar?.stop();
  if (!o.dryRun) odb.refresh();
}

/** Remove a fan-out directory once nothing is in it. */
function dropEmpty(repo: Repository, two: string): void {
  if (two === "") return;
  try {
    repo.ctx.fs.rmdir(`${repo.odb.dir}/${two}`);
  } catch {
    // Not empty, or somebody else was quicker.
  }
}

export interface LiveOptions {
  /** More starting points. */
  heads?: Iterable<Oid>;
  /** Count what was written after this as in use, with all it leads to. */
  recent?: number;
  progress?: boolean;
  /** Do not look into packs of a partial clone's remote. */
  skip?: (oid: Oid) => boolean;
}

/** Every object that refs, reflogs and indexes of all work trees need. */
export function liveObjects(repo: Repository, o: LiveOptions = {}): Set<Oid> {
  const bar = o.progress ? Progress.delayed(repo.ctx, "Checking connectivity", 0) : null;
  let n = 0;
  const reach = new Reach(repo, { skip: o.skip, visit: () => bar?.update(++n), missing: refuse });
  for (const r of indexRoots(repo)) reach.add(r.oid, r.type ?? null, r.name);
  for (const r of refRoots(repo, "unable to parse object:")) reach.add(r.oid);
  for (const r of reflogRoots(repo)) reach.add(r.oid);
  for (const r of autostashRoots(repo)) reach.add(r.oid);
  for (const oid of o.heads ?? []) reach.add(oid);
  if (o.recent !== undefined) {
    const { recent } = o;
    const times = recent === Infinity ? new Map<Oid, number>() : objectTimes(repo, (p) => !p.has("mtimes") && p.mtime <= recent);
    for (const oid of recentObjects(repo, times, recent, (x) => reach.seen.has(x) || o.skip?.(x) === true)) {
      reach.seen.add(oid);
      bar?.update(++n);
    }
  }
  bar?.stop();
  return reach.seen;

  function refuse(oid: Oid, type: ObjectType | null, from: Oid | null, problem?: GitError): void {
    if (type === "commit" && from !== null && repo.odb.tryInfo(from)?.type === "commit") repo.node(oid, from);
    if (problem?.code === "OBJECT_CORRUPT") throw problem;
    repo.odb.tryRead(oid);
    throw fatal(type === "tree" ? `bad tree object ${oid}` : `unable to parse object: ${oid}`, "OBJECT_CORRUPT");
  }
}

export function refusePrecious(repo: Repository, what: string): void {
  if (repo.precious) throw fatal(`cannot ${what} in a precious-objects repo`);
}

/** Forget cut-off points of a shallow history that nothing leads to any more. */
export function pruneShallow(repo: Repository, live: (oid: Oid) => boolean, dryRun = false): void {
  const { ctx } = repo;
  const all = [...repo.shallow];
  const gone = all.filter((c) => !live(c));
  if (dryRun) for (const c of gone) ctx.out(`Removing ${c} from .git/shallow\n`);
  if (dryRun || gone.length === 0) return;
  const lock = LockFile.take(ctx, repo.shallowPath);
  const kept = all.filter(live).sort();
  if (kept.length) {
    lock.write(kept.map((c) => c + "\n").join(""));
    lock.commit();
  } else {
    ctx.fs.unlink(repo.shallowPath);
    lock.rollback();
  }
  repo.resetGrafts();
}

export interface PruneAllOptions {
  dryRun: boolean;
  verbose: boolean;
  /** Only what is older than this goes away. */
  expire: number;
}

/** Remove loose objects outside `live`, which is only asked for when there are any, and files that broken-off commands left behind. */
export function pruneLoose(repo: Repository, live: () => ReadonlySet<Oid>, o: PruneAllOptions): void {
  const { ctx, odb } = repo;
  const { fs } = ctx;
  const old = (path: BStr): boolean => {
    const st = fs.lstat(path);
    return st !== null && st.mtimeSec <= o.expire;
  };
  const temporary = (path: BStr, isDir = false): void => {
    if (!old(path)) return;
    if (o.dryRun || o.verbose) ctx.out(`Removing stale temporary ${isDir ? "directory" : "file"} ${odb.shown(path)}\n`);
    if (o.dryRun) return;
    if (isDir) removeTree(fs, path);
    else fs.unlink(path);
  };
  for (let i = 0; i < 256; i++) {
    const two = i.toString(16).padStart(2, "0");
    const dir = `${odb.dir}/${two}`;
    for (const { name } of readDirOrEmpty(fs, dir)) {
      const path = `${dir}/${name}`;
      if (name.length === repo.algo.hexsz - 2 && /^[0-9a-f]+$/.test(name)) {
        const oid = two + name;
        if (live().has(oid) || !old(path)) continue;
        if (o.dryRun || o.verbose) ctx.out(`${oid} ${odb.tryInfo(oid)?.type ?? "unknown"}\n`);
        if (!o.dryRun) fs.unlink(path);
      } else if (name.startsWith("tmp_obj_")) temporary(path);
      else ctx.err(`bad sha1 file: ${odb.shown(path)}\n`);
    }
    if (!o.dryRun) dropEmpty(repo, two);
  }
  odb.refresh();
  prunePackedObjects(repo, { dryRun: o.dryRun, quiet: true });
  for (const dir of [odb.dir, `${odb.dir}/pack`]) {
    for (const e of readDirOrEmpty(fs, dir)) if (e.name.startsWith("tmp_")) temporary(`${dir}/${e.name}`, e.kind === "dir");
  }
}
