import type { Oid } from "../objects/hash.js";
import { MIDX_CHAIN, MIDX_DIR, MIDX_FILE, type MultiPackIndex } from "../objects/midx.js";
import type { FileSystem } from "../platform/types.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { isErrno } from "../util/errors.js";
import { readDirOrEmpty, removeFile } from "../util/fsutil.js";
import type { LockFile } from "../util/lock.js";

/** Files of an index in layers. */

/** Make `chain` the layers in use, the lowest first. `lock` is the one of the chain file, `old` the index until now. */
export function commitChain(repo: Repository, dir: BStr, lock: LockFile, chain: readonly Oid[], old: MultiPackIndex | null): void {
  const { fs } = repo.ctx;
  if (old?.path === `${dir}/${MIDX_FILE}`) linkAsLayer(fs, dir, old.checksum);
  lock.write(chain.map((c) => c + "\n").join(""));
  lock.closeFile();
  repo.adjustShared(lock.lockPath, false);
  lock.commit();
  sweepMidx(fs, `${dir}/${MIDX_DIR}`, new Set(chain));
  removeFile(fs, `${dir}/${MIDX_FILE}`);
  sweepMidx(fs, dir, new Set());
}

/** The index for all packs becomes the lowest layer of a chain. */
function linkAsLayer(fs: FileSystem, dir: BStr, checksum: Oid): void {
  const to = `${dir}/${MIDX_DIR}/multi-pack-index-${checksum}`;
  const link = (from: BStr, target: BStr): void => {
    try {
      fs.link(from, target);
    } catch (e) {
      if (!isErrno(e, "ENOENT") && !isErrno(e, "EEXIST")) throw e;
    }
  };
  link(`${dir}/${MIDX_FILE}`, `${to}.midx`);
  for (const ext of ["bitmap", "rev"]) link(`${dir}/multi-pack-index-${checksum}.${ext}`, `${to}.${ext}`);
}

/** Remove files that belong to indexes that are gone. */
export function sweepMidx(fs: FileSystem, dir: BStr, keep: ReadonlySet<Oid>): void {
  for (const { name } of readDirOrEmpty(fs, dir)) {
    const m = /^multi-pack-index-([0-9a-z]+)\.(midx|bitmap|rev)$/.exec(name);
    if (m && !keep.has(m[1]!)) removeFile(fs, `${dir}/${name}`);
  }
}

/** Do without any index over many packs. */
export function dropMidx(fs: FileSystem, dir: BStr): void {
  removeFile(fs, `${dir}/${MIDX_CHAIN}`);
  removeFile(fs, `${dir}/${MIDX_FILE}`);
  sweepMidx(fs, dir, new Set());
  sweepMidx(fs, `${dir}/${MIDX_DIR}`, new Set());
}
