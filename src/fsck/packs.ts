import { BadEntry, type Pack } from "../objects/pack.js";
import type { ObjectType, Oid } from "../objects/hash.js";
import { readSide, sumFile, trailer } from "../packs/index-file.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { GitError, isErrno } from "../util/errors.js";
import { exists, readOrNull } from "../util/fsutil.js";

export interface PackVisitor {
  object(oid: Oid, type: ObjectType, data: Uint8Array): void;
  /** Called with 1 for every object, and at last with 0. */
  step(n: number): void;
}

/** Whether the index of a pack can be read; says why when not. */
function indexUsable(repo: Repository, pack: Pack): boolean {
  try {
    return pack.count >= 0;
  } catch (e) {
    if (!(e instanceof GitError) && !isErrno(e, "ENOENT", "EACCES")) throw e;
    if (e instanceof GitError) repo.ctx.error(e.message);
    repo.ctx.error(`packfile ${repo.showFile(pack.packPath)} index not opened`);
    return false;
  }
}

/** Read everything in a pack and compare it with the checksums there are. False when something was wrong. */
export function checkPack(repo: Repository, pack: Pack, v: PackVisitor): boolean {
  const { ctx, algo } = repo;
  const { platform } = ctx;
  const shown = repo.showFile(pack.packPath);
  let ok = true;
  const fail = (m: BStr): void => {
    ctx.error(m);
    ok = false;
  };
  if (!indexUsable(repo, pack)) return false;
  if (!trailer(platform, algo, ctx.fs.readFile(pack.idxPath)).ok) fail(`Packfile index for ${shown} hash mismatch`);
  if (!pack.usable()) {
    fail(`packfile ${shown} cannot be accessed`);
    return false;
  }
  const fd = ctx.fs.open(pack.packPath, "r");
  try {
    if (sumFile(ctx, fd, pack.size - algo.rawsz, algo) !== pack.checksum()) fail(`${shown} pack checksum mismatch`);
  } finally {
    ctx.fs.close(fd);
  }
  const { offsets, positions } = pack.order();
  for (let i = 0; i < offsets.length; i++) {
    const at = offsets[i]!;
    const row = positions[i]!;
    const oid = pack.index.oidAt(row);
    const crc = pack.index.crcAt(row);
    if (crc !== null && platform.zlib.crc32(pack.file.slice(at, pack.endOf(at) - at)) !== crc) {
      fail(`index CRC mismatch for object ${oid} from ${shown} at offset ${at}`);
    }
    const o = unpack(pack, at);
    if (!o) fail(`cannot unpack ${oid} from ${shown} at offset ${at}`);
    else if (repo.odb.hash(o.type, o.data) !== oid) fail(`packed ${oid} from ${shown} is corrupt`);
    else v.object(oid, o.type, o.data);
    v.step(1);
  }
  v.step(0);
  return ok;
}

function unpack(pack: Pack, at: number): { type: ObjectType; data: Uint8Array } | null {
  try {
    return pack.read(at);
  } catch (e) {
    if (!(e instanceof BadEntry)) throw e;
    return null;
  }
}

/** Whether the .rev file of a pack, if any, lists the objects in the right order. */
export function checkReverse(repo: Repository, pack: Pack): boolean {
  const { ctx, algo } = repo;
  const shown = repo.showFile(pack.packPath);
  const unloadable = (e: unknown): boolean => {
    if (e instanceof GitError) ctx.error(e.message.replace(path, repo.showFile(path)));
    else if (!isErrno(e, "ENOENT", "EACCES")) throw e;
    ctx.error(`unable to load rev-index for pack '${shown}'`);
    return false;
  };
  const path = pack.sidecar("rev");
  let stored: Uint32Array;
  try {
    if (pack.count >= 0 && !exists(ctx.fs, path)) return true;
    stored = readSide(ctx.fs, algo, path, "RIDX", pack.count, "reverse-index");
  } catch (e) {
    return unloadable(e);
  }
  let ok = true;
  if (!trailer(ctx.platform, algo, readOrNull(ctx.fs, path)!).ok) {
    ctx.error("invalid checksum");
    ok = false;
  }
  const { positions } = pack.order();
  for (let i = 0; i < stored.length; i++) {
    if (stored[i] === positions[i]) continue;
    ctx.error(`invalid rev-index position at ${i}: ${positions[i]} != ${stored[i]}`);
    ok = false;
  }
  if (!ok) ctx.error(`invalid rev-index for pack '${shown}'`);
  return ok;
}

/** Whether a bitmap file, if there is one, has the checksum it ends in. */
export function checkBitmap(repo: Repository, path: BStr): boolean {
  const { ctx, algo } = repo;
  const b = readOrNull(ctx.fs, path);
  if (b === null || (b.length >= algo.rawsz && trailer(ctx.platform, algo, b).ok)) return true;
  ctx.error(`bitmap file '${repo.showFile(path)}' has invalid checksum`);
  return false;
}
