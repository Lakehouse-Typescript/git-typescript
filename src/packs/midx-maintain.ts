import type { BStr } from "../util/bytes.js";
import { runGit } from "../cli/nested.js";
import { MIDX_FILE, openMidx, type MultiPackIndex } from "../objects/midx.js";
import { Pack } from "../objects/pack.js";
import type { Repository } from "../repository.js";
import { concat, unbin } from "../util/bytes.js";
import { fatal, GitError, isErrno } from "../util/errors.js";
import { exists, removeFile } from "../util/fsutil.js";
import { Progress } from "../util/progress.js";
import { trailer } from "./index-file.js";
import { writeMidx } from "./midx-write.js";

/** Checking an index over many packs, and working with the packs it lists. */

export interface MidxPlace {
  objectDir: BStr;
  progress: boolean;
}

const packDir = (at: MidxPlace): BStr => `${at.objectDir}/pack`;

/** A pack that the index lists; null when its file is gone. */
function openPack(repo: Repository, at: MidxPlace, name: BStr): Pack | null {
  const path = `${packDir(at)}/${name}`;
  const st = name.endsWith(".idx") ? repo.ctx.fs.stat(path.slice(0, -4) + ".pack") : null;
  return st && new Pack(repo.odb, path, st.mtimeSec, true);
}

/** Why something cannot be read: nothing more to say when the file is gone, null when all is well. */
function trouble(read: () => unknown): BStr[] | null {
  try {
    read();
    return null;
  } catch (e) {
    if (e instanceof GitError) return [e.message];
    if (isErrno(e, "ENOENT", "EACCES", "EPERM", "ENOTDIR")) return [];
    throw e;
  }
}

/** What keeps the objects of a pack from being read. */
function faults(repo: Repository, pack: Pack): BStr[] {
  const shown = `packfile ${repo.odb.shown(pack.packPath)}`;
  const index = trouble(() => pack.index);
  if (index) return [...index, `${shown} index unavailable`];
  const file = trouble(() => pack.file);
  return file?.length === 0 ? [`${shown} cannot be accessed`] : (file ?? []);
}

export function verifyMidx(repo: Repository, at: MidxPlace): number {
  const { ctx, odb } = repo;
  const top = openMidx(odb, packDir(at));
  if (!top) {
    if (!exists(ctx.fs, `${packDir(at)}/${MIDX_FILE}`)) return 0;
    ctx.error("multi-pack-index file exists, but failed to parse");
    return 1;
  }
  let bad = 0;
  const report = (text: string): void => {
    bad = 1;
    ctx.err(text + "\n");
  };
  const bar = (title: string, total: number): Progress | null => (at.progress ? new Progress(ctx, title, total) : null);
  // Of these there are many, and each is quick.
  const step = (p: Progress | null, done: number): void => {
    if (p && (done % 4096 === 0 || done === p.total)) p.update(done);
  };
  const layers = top.layers();
  if (layers.some((l) => !trailer(ctx.platform, repo.algo, l.file.slice(0, l.file.size)).ok)) report("incorrect checksum");

  const names = layers.flatMap((l) => l.packs);
  const looking = at.progress ? Progress.delayed(ctx, "Looking for referenced packfiles", names.length) : null;
  const packs = names.map((name, i) => {
    const pack = openPack(repo, at, name);
    if (!pack) report(`failed to load pack in position ${i}`);
    looking?.update(i + 1);
    return pack;
  });
  looking?.stop();
  if (top.total === 0) {
    report("the midx contains no oid");
    return bad;
  }

  const ordering = bar("Verifying OID order in multi-pack-index", top.total - layers.length);
  let checked = 0;
  for (const l of layers) {
    for (let i = 0; i + 1 < l.count; i++) {
      const [a, b] = [l.oidAt(i), l.oidAt(i + 1)];
      if (a >= b) report(`oid lookup out of order: oid[${l.below + i}] = ${a} >= ${b} = oid[${l.below + i + 1}]`);
      step(ordering, ++checked);
    }
  }
  ordering?.stop();

  // Pack by pack, so that only one index is in use at a time.
  const rows: { layer: MultiPackIndex; i: number; pack: number }[] = [];
  for (const layer of layers) for (let i = 0; i < layer.count; i++) rows.push({ layer, i, pack: layer.packsBelow + layer.entryAt(i).pack });
  const sorting = bar("Sorting objects by packfile", rows.length);
  sorting?.update(0);
  rows.sort((a, b) => a.pack - b.pack);
  sorting?.update(rows.length);
  sorting?.stop();
  const offsets = bar("Verifying object offsets", rows.length);
  const wrong = new Map<Pack, readonly BStr[]>();
  rows.forEach(({ layer, i }, n) => {
    const oid = layer.oidAt(i);
    const what = `oid[${layer.below + i}] = ${oid}`;
    const hit = top.find(oid);
    const entry = hit?.layer.entryAt(hit.i);
    const pack = entry && packs[hit!.layer.packsBelow + entry.pack];
    if (pack && !wrong.has(pack)) wrong.set(pack, faults(repo, pack));
    const why = pack && wrong.get(pack)!;
    for (const w of why ?? []) ctx.error(w);
    if (!pack || why!.length) report(`failed to load pack entry for ${what}`);
    else {
      const { index } = pack;
      const pos = index.find(oid);
      const there = pos < 0 ? 0 : index.offsetAt(pos);
      if (entry.offset !== there) report(`incorrect object offset for ${what}: ${entry.offset.toString(16)} != ${there.toString(16)}`);
    }
    step(offsets, n + 1);
  });
  offsets?.stop();
  for (const p of packs) p?.close();
  top.close();
  return bad;
}

/** How many objects the index takes from each pack. */
function referenced(midx: MultiPackIndex, bar: Progress | null): Uint32Array {
  const out = new Uint32Array(midx.packs.length);
  for (let i = 0; i < midx.count; i++) {
    out[midx.entryAt(i).pack]!++;
    bar?.update(i + 1);
  }
  bar?.stop();
  return out;
}

/** Delete the packs that no object is taken from. */
export function expireMidxPacks(repo: Repository, at: MidxPlace): number {
  const { ctx } = repo;
  const midx = openMidx(repo.odb, packDir(at));
  if (!midx) return 0;
  if (midx.base) throw fatal("cannot expire packs from an incremental multi-pack-index");
  const counts = referenced(midx, at.progress ? Progress.delayed(ctx, "Counting referenced objects", midx.count) : null);
  const drop = new Set<BStr>();
  const bar = at.progress ? Progress.delayed(ctx, "Finding and deleting unreferenced packfiles", midx.packs.length) : null;
  midx.packs.forEach((name, i) => {
    bar?.update(i + 1);
    if (counts[i]! > 0) return;
    const pack = openPack(repo, at, name);
    if (!pack || pack.has("keep") || pack.has("mtimes")) return;
    pack.close();
    unlinkPack(repo, pack.idxPath.slice(0, -4));
    drop.add(name);
  });
  bar?.stop();
  midx.close();
  return drop.size ? writeMidx(repo, { objectDir: at.objectDir, drop, progress: at.progress }).status : 0;
}

/** Remove a pack; its index goes first, so that no one starts to use it. `stem` has no extension. */
export function unlinkPack(repo: Repository, stem: BStr): void {
  for (const ext of ["idx", "rev", "keep", "promisor", "mtimes", "bitmap", "pack"]) removeFile(repo.ctx.fs, `${stem}.${ext}`);
}

/** Put the objects of small packs into a new one. A `batch` of 0 takes all packs. */
export async function repackMidx(repo: Repository, at: MidxPlace, batch: number): Promise<number> {
  const { ctx, config } = repo;
  const midx = openMidx(repo.odb, packDir(at));
  if (!midx) return 0;
  if (midx.base) throw fatal("cannot repack an incremental multi-pack-index");
  const takeKept = config.bool("repack.packkeptobjects", false);
  const counts = referenced(midx, null);
  const packs = midx.packs
    .map((name, i) => ({ i, pack: openPack(repo, at, name) }))
    .filter((p): p is { i: number; pack: Pack } => p.pack !== null && (takeKept || !p.pack.has("keep")) && !p.pack.has("mtimes"));
  const usable = packs.filter(({ pack }) => {
    const why = trouble(() => pack.index);
    for (const w of why ?? []) ctx.error(w);
    return !why;
  });
  usable.sort((a, b) => a.pack.mtime - b.pack.mtime);
  const chosen = new Set<number>();
  let total = 0;
  for (const { i, pack } of usable) {
    if (batch > 0) {
      if (total >= batch) break;
      const n = pack.index.count;
      const expected = n === 0 ? 0 : Math.floor((pack.size * counts[i]!) / n);
      if (expected >= batch) continue;
      total += expected;
    }
    chosen.add(i);
  }
  for (const { pack } of packs) pack.close();
  if (chosen.size < 2) return 0;

  const wanted: Uint8Array[] = [];
  for (let i = 0; i < midx.count; i++) if (chosen.has(midx.entryAt(i).pack)) wanted.push(unbin(midx.oidAt(i) + "\n"));
  midx.close();
  const args = ["pack-objects", `${repo.odb.shown(packDir(at))}/pack`];
  if (config.bool("repack.usedeltabaseoffset", true)) args.push("--delta-base-offset");
  if (config.bool("repack.usedeltaislands", false)) args.push("--delta-islands");
  args.push(at.progress ? "--progress" : "-q");
  const { status } = await runGit(ctx, args, { stdin: concat(wanted), stderr: "inherit" });
  if (status !== 0) {
    ctx.error("could not finish pack-objects");
    return 1;
  }
  repo.odb.refresh();
  return writeMidx(repo, { objectDir: at.objectDir, progress: at.progress }).status;
}
