import type { Oid } from "../objects/hash.js";
import { createTemp, encodeIndex, installFile, sortRows, type IndexRow, type Place } from "../packs/index-file.js";
import type { Repository } from "../repository.js";
import { fromHex, putU32, type BStr } from "../util/bytes.js";
import { removeFile } from "../util/fsutil.js";

const HEAD = 12;
/** Data waits in memory up to this many bytes. */
const BUFFER = 1 << 20;

/** A pack that is still growing. Everything in it can be read back at any time. */
export class PackFile {
  private readonly fd: number;
  private readonly path: BStr;
  private readonly place: Place;
  private readonly buf = new Uint8Array(BUFFER);
  private fill = 0;
  /** Bytes that have reached the file. */
  private flushed = 0;
  readonly rows: IndexRow[] = [];

  constructor(private readonly repo: Repository) {
    this.place = { ctx: repo.ctx, repo };
    const { fd, path } = createTemp(this.place, `${repo.objectDir}/pack`, "tmp_pack_", 0o444);
    this.fd = fd;
    this.path = path;
    this.write(this.head(0));
  }

  private head(count: number): Uint8Array {
    const b = new Uint8Array(HEAD);
    putU32(b, 0, 0x5041434b);
    putU32(b, 4, 2);
    putU32(b, 8, count);
    return b;
  }

  get size(): number {
    return this.flushed + this.fill;
  }

  write(b: Uint8Array): void {
    if (this.fill + b.length > BUFFER) this.flush();
    if (b.length > BUFFER) {
      this.repo.ctx.fs.write(this.fd, b, 0, b.length, this.flushed);
      this.flushed += b.length;
      return;
    }
    this.buf.set(b, this.fill);
    this.fill += b.length;
  }

  /** Forget everything after the first `size` bytes. */
  rewind(size: number): void {
    if (size < this.flushed) {
      this.repo.ctx.fs.ftruncate(this.fd, size);
      this.flushed = size;
      this.fill = 0;
    } else this.fill = size - this.flushed;
  }

  private flush(): void {
    if (this.fill === 0) return;
    this.repo.ctx.fs.write(this.fd, this.buf, 0, this.fill, this.flushed);
    this.flushed += this.fill;
    this.fill = 0;
  }

  read(from: number, to: number): Uint8Array {
    if (from >= this.flushed) return this.buf.slice(from - this.flushed, to - this.flushed);
    if (to > this.flushed) this.flush();
    const out = new Uint8Array(to - from);
    for (let at = 0; at < out.length; ) {
      const n = this.repo.ctx.fs.read(this.fd, out, at, out.length - at, from + at);
      if (n === 0) throw new Error("the pack lost data");
      at += n;
    }
    return out;
  }

  /** Fill in the number of objects and the checksum, and move the pack to where git looks for it. */
  install(): BStr {
    const { repo } = this;
    const { fs, platform } = repo.ctx;
    this.flush();
    const end = this.flushed;
    const head = this.head(this.rows.length);
    fs.write(this.fd, head, 0, HEAD, 0);
    const hasher = platform.createHash(repo.algo.name).update(head);
    for (let at = HEAD; at < end; at += BUFFER) hasher.update(this.read(at, Math.min(end, at + BUFFER)));
    const sum: Oid = hasher.digest();
    fs.write(this.fd, fromHex(sum), 0, sum.length / 2, end);
    if (repo.fsyncs("pack")) repo.ctx.sync(this.fd);
    fs.close(this.fd);
    fs.chmod(this.path, 0o444);
    repo.adjustShared(this.path, false);
    const base = `${repo.objectDir}/pack/pack-${sum}`;
    fs.rename(this.path, base + ".pack");
    const rows = sortRows(this.rows);
    installFile(this.place, base + ".idx", encodeIndex(platform, repo.algo, rows, sum), "tmp_idx_");
    return base + ".pack";
  }

  discard(): void {
    this.repo.ctx.fs.close(this.fd);
    removeFile(this.repo.ctx.fs, this.path);
  }
}
