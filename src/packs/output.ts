import type { Repository } from "../repository.js";
import type { Oid } from "../objects/hash.js";
import { fromHex, putU32, type BStr } from "../util/bytes.js";
import { sumFile } from "./receive.js";
import { createTemp, DEFAULT_INDEX, encodeIndex, encodeMtimes, encodeReverse, installFile, reverseOrder, sortRows, type IndexRow, type IndexStyle } from "./index-file.js";
import type { PackItem } from "./plan.js";
import { PackOutput, type PackWriter } from "./write.js";

export interface PackFileOptions {
  /** Path in front of "-<checksum>.pack". */
  base: BStr;
  /** Start another pack before one gets larger than this. */
  maxSize?: number;
  index?: IndexStyle;
  /** Write a .rev file too. */
  reverse?: boolean;
  /** Ages of the objects, for a pack of unreachable ones. */
  mtimes?: (oid: Oid) => number;
  onProgress?: (done: number, bytes: number) => void;
  /** Called with each pack once its .pack file is in place and before its .idx file is. */
  onPack?: (path: BStr, rows: readonly IndexRow[], checksum: Oid) => void;
}

/** Write items, bases before what needs them, into one or more packs below `o.base`. Returns their checksums. */
export function writePackFiles(repo: Repository, w: PackWriter, items: readonly PackItem[], o: PackFileOptions): Oid[] {
  const { ctx } = repo;
  const { fs, platform } = ctx;
  const { algo } = repo;
  const place = { ctx, repo };
  const names: Oid[] = [];
  let bytes = 0;
  let queue: PackItem[] = [];
  let next = 0;
  do {
    w.file = names.length;
    const { fd, path: tmp } = createTemp(place, repo.objectDir + "/pack", "tmp_pack_", 0o444);
    try {
      const out = new PackOutput(repo, (b) => void fs.write(fd, b));
      const expected = items.length - w.written;
      out.header(expected);
      const mine: PackItem[] = [];
      fill: for (;;) {
        for (let k = 0; k < queue.length; k++) {
          const it = queue[k]!;
          if (!w.put(out, it, mine.length > 0 ? o.maxSize : undefined)) {
            queue = queue.slice(k);
            break fill;
          }
          mine.push(it);
          o.onProgress?.(w.written, bytes + out.size);
        }
        queue = [];
        if (next >= items.length) break;
        queue = w.family(items[next++]!);
      }
      let sum = out.finish();
      if (mine.length !== expected) {
        const count = new Uint8Array(4);
        putU32(count, 0, mine.length);
        fs.write(fd, count, 0, 4, 8);
        sum = sumFile(ctx, fd, out.size - algo.rawsz, algo);
        fs.write(fd, fromHex(sum), 0, algo.rawsz, out.size - algo.rawsz);
      }
      bytes += out.size;
      if (repo.fsyncs("pack")) fs.fsync(fd);
      const rows: IndexRow[] = sortRows(mine.map((i) => ({ oid: i.oid, offset: i.at, crc: i.crc })));
      const base = `${o.base}-${sum}`;
      repo.adjustShared(tmp, false);
      fs.rename(tmp, base + ".pack");
      if (o.reverse) installFile(place, base + ".rev", encodeReverse(platform, algo, reverseOrder(rows), sum), "tmp_rev_");
      if (o.mtimes) installFile(place, base + ".mtimes", encodeMtimes(platform, algo, rows.map((r) => o.mtimes!(r.oid)), sum), "tmp_mtimes_");
      o.onPack?.(base, rows, sum);
      installFile(place, base + ".idx", encodeIndex(platform, algo, rows, sum, o.index ?? DEFAULT_INDEX), "tmp_idx_");
      names.push(sum);
    } catch (e) {
      if (fs.lstat(tmp)) fs.unlink(tmp);
      throw e;
    } finally {
      fs.close(fd);
    }
  } while (queue.length > 0 || next < items.length);
  return names;
}
