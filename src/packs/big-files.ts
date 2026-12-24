import { PackFile } from "../fast-import/pack-file.js";
import type { Oid } from "../objects/hash.js";
import { OBJ_BLOB } from "../objects/pack.js";
import type { FileSystem } from "../platform/types.js";
import { StreamDeflate } from "../platform/zlib/stream-out.js";
import type { Repository } from "../repository.js";
import { unbin, type BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { entryHeader } from "./entry.js";

const PIECE = 1 << 22;
/** Up to this size a file is compressed in one go. */
const WHOLE = 1 << 24;

/** Content that can be read more than once, from any place. */
export interface Source {
  readonly size: number;
  read(at: number, length: number): Uint8Array;
}

export const bytesSource = (data: Uint8Array): Source => ({ size: data.length, read: (at, length) => data.subarray(at, at + length) });

export function openSource(fs: FileSystem, path: BStr): Source & Disposable {
  const fd = fs.open(path, "r");
  return {
    size: fs.fstat(fd).size,
    read(at, length) {
      const out = new Uint8Array(length);
      for (let n = 0; n < length; ) {
        const got = fs.read(fd, out, n, length - n, at + n);
        if (got === 0) throw fatal("the file got shorter while it was read");
        n += got;
      }
      return out;
    },
    [Symbol.dispose]: () => fs.close(fd),
  };
}

function* pieces(from: Source): Generator<{ data: Uint8Array; last: boolean }> {
  const step = from.size <= WHOLE ? WHOLE : PIECE;
  for (let at = 0; at < from.size; at += step) {
    const length = Math.min(step, from.size - at);
    yield { data: from.read(at, length), last: at + length === from.size };
  }
}

/** Puts files beyond core.bigFileThreshold straight into packs, a piece at a time. */
export class BigFiles {
  private threshold: number | null = null;
  private pack: PackFile | null = null;
  private readonly made = new Set<Oid>();
  private depth = 0;

  constructor(private readonly repo: Repository) {}

  isBig(size: number): boolean {
    this.threshold ??= this.repo.config.int("core.bigfilethreshold", 512 << 20);
    return size > this.threshold;
  }

  /** One pack for everything stored until `finish`. Without that call nothing is kept. */
  begin(): { finish(): void } & Disposable {
    this.depth++;
    return {
      finish: () => {
        if (this.depth === 1) this.finish();
      },
      [Symbol.dispose]: () => {
        if (--this.depth > 0) return;
        this.pack?.discard();
        this.pack = null;
        this.made.clear();
      },
    };
  }

  private finish(): void {
    const { pack } = this;
    if (!pack) return;
    this.pack = null;
    if (pack.rows.length === 0) return pack.discard();
    pack.install();
    this.made.clear();
    this.repo.odb.refresh();
  }

  private hasher(size: number): ReturnType<Repository["ctx"]["platform"]["createHash"]> {
    return this.repo.ctx.platform.createHash(this.repo.algo.name).update(unbin(`blob ${size}\0`));
  }

  hash(from: Source): Oid {
    const h = this.hasher(from.size);
    for (const { data } of pieces(from)) h.update(data);
    return h.digest();
  }

  store(from: Source): Oid {
    const { config } = this.repo;
    const limit = config.int("pack.packsizelimit", 0);
    const level = config.int("pack.compression") ?? config.int("core.compression") ?? -1;
    if (level < -1 || level > 9) throw fatal(`bad pack compression level ${level}`);
    using all = this.begin();
    let oid = this.append(from, level, limit);
    if (oid === null) {
      this.finish();
      oid = this.append(from, level, 0)!;
    }
    all.finish();
    return oid;
  }

  /** Add to the current pack; null when it would grow beyond `limit`. */
  private append(from: Source, level: number, limit: number): Oid | null {
    const { repo } = this;
    const { zlib } = repo.ctx.platform;
    const pack = (this.pack ??= new PackFile(repo));
    const offset = pack.size;
    const room = limit > 0 && pack.rows.length > 0 ? limit - repo.algo.rawsz : Infinity;
    const hasher = this.hasher(from.size);
    let crc = 0;
    const put = (b: Uint8Array): void => {
      crc = zlib.crc32(b, crc);
      pack.write(b);
    };
    put(entryHeader(OBJ_BLOB, from.size));
    const out = from.size > WHOLE ? new StreamDeflate(zlib, level, put) : null;
    for (const { data, last } of pieces(from)) {
      hasher.update(data);
      if (out) out.push(data, last);
      else put(zlib.deflate(data, level));
      if (pack.size <= room) continue;
      pack.rewind(offset);
      return null;
    }
    const oid = hasher.digest();
    if (this.made.has(oid) || repo.odb.freshen(oid)) pack.rewind(offset);
    else {
      pack.rows.push({ oid, crc, offset });
      this.made.add(oid);
    }
    return oid;
  }
}
