import type { Oid } from "../objects/hash.js";
import type { Pack } from "../objects/pack.js";
import type { Repository } from "../repository.js";
import { bin, lines } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { readSide } from "./index-file.js";
import { Reach } from "./reach.js";

/** Objects nobody refers to, and when each of them was last written or asked for. */

/** The ages kept with a pack of unreachable objects, in name order. */
export function packTimes(repo: Repository, pack: Pack): Uint32Array {
  return readSide(repo.ctx.fs, repo.algo, pack.sidecar("mtimes"), "MTME", pack.count, "mtimes");
}

/** Every object of our own object directory with its latest time, packs that `skip` names aside. */
export function objectTimes(repo: Repository, skip: (p: Pack) => boolean = () => false): Map<Oid, number> {
  const times = new Map<Oid, number>();
  const note = (oid: Oid, t: number): void => {
    const had = times.get(oid);
    if (had === undefined || had < t) times.set(oid, t);
  };
  for (const { oid, path } of repo.odb.looseObjects()) {
    const st = repo.ctx.fs.lstat(path);
    if (st) note(oid, st.mtimeSec);
  }
  for (const p of repo.odb.packs()) {
    if (!p.local || skip(p)) continue;
    const own = p.has("mtimes") ? packTimes(repo, p) : null;
    const { index } = p;
    const { positions } = p.order();
    for (const i of positions) note(index.oidAt(i), own ? own[i]! : Math.floor(p.mtime));
  }
  return times;
}

/** Objects that `gc.recentObjectsHook` commands ask to keep whatever their age. */
function hookedObjects(repo: Repository): Oid[] {
  const out: Oid[] = [];
  for (const cmd of repo.config.list("gc.recentobjectshook")) {
    const r = repo.ctx.run([cmd], { shell: true, stdout: "pipe", stderr: "inherit", stdin: "ignore", cwd: repo.workTree ?? repo.gitDir });
    const failed = (): Error => fatal("unable to enumerate additional recent objects");
    for (const l of lines(bin(r.stdout))) {
      if (l.length !== repo.algo.hexsz || !/^[0-9a-fA-F]+$/.test(l)) {
        repo.ctx.error(`invalid extra cruft tip: '${l}'`);
        throw failed();
      }
      const oid = l.toLowerCase();
      if (repo.odb.has(oid, true)) out.push(oid);
    }
    if (r.status !== 0) throw failed();
  }
  return out;
}

/** Something in `times` is old enough to go. */
export function anyOld(times: ReadonlyMap<Oid, number>, cutoff: number): boolean {
  for (const t of times.values()) if (t <= cutoff) return true;
  return false;
}

/** The objects of `times` that are newer than `cutoff`, and all that they lead to. The hook may name more. */
export function recentObjects(repo: Repository, times: ReadonlyMap<Oid, number>, cutoff: number, skip?: (oid: Oid) => boolean): Set<Oid> {
  const reach = new Reach(repo, { skip });
  for (const [oid, t] of times) if (t > cutoff) reach.add(oid);
  for (const oid of hookedObjects(repo)) reach.add(oid);
  return reach.seen;
}
