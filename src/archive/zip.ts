import type { Oid } from "../objects/hash.js";
import { isLnk, isReg, type Zlib } from "../platform/types.js";
import { concat, unbin, type BStr } from "../util/bytes.js";
import type { ArchiveEntry, ArchiveWriter } from "./format.js";
import { sizeOf } from "./tar.js";

const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;
/** Sizes follow the data. */
const FLAG_STREAMED = 8;
const FLAG_UTF8 = 0x800;
/** Files above this size are stored: they are compressed in one piece. */
const MAX_DEFLATE = 1 << 30;
const MAX16 = 0xffff;
const MAX32 = 0xffffffff;

const u16 = (n: number): number[] => [n & 0xff, (n >>> 8) & 0xff];
const u32 = (n: number): number[] => [...u16(n % 65536), ...u16(Math.floor(n / 65536) % 65536)];
const u64 = (n: number): number[] => [...u32(n % 2 ** 32), ...u32(Math.floor(n / 2 ** 32))];

const isUtf8 = (s: BStr): boolean => {
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(unbin(s));
    return true;
  } catch {
    return false;
  }
};

interface Sizes {
  crc: number;
  packed: number;
  size: number;
}
/** Sizes that take 64 bits. */
const isBig = (n: Omit<Sizes, "crc">): boolean => n.size >= MAX32 || n.packed >= MAX32;

export interface ZipOptions {
  /** 0 to 9, or -1 for the usual level. */
  level: number;
  time: number;
  /** Minutes east of UTC at that time: archives carry local time. */
  zone: number;
  commit: Oid | null;
  /** Whether a file is binary, by its attributes and its first bytes. */
  isBinary(path: BStr | null, start: Uint8Array): boolean;
  warn(message: BStr): void;
}

/** Writes ZIP archives. */
export class ZipWriter implements ArchiveWriter {
  private offset = 0;
  private count = 0;
  private readonly directory: Uint8Array[] = [];
  private readonly stamp: number[];
  private readonly timeExtra: number[];

  constructor(
    private readonly out: (data: Uint8Array) => void,
    private readonly zlib: Zlib,
    private readonly o: ZipOptions,
  ) {
    const d = new Date((o.time + o.zone * 60) * 1000);
    const time = (d.getUTCHours() << 11) | (d.getUTCMinutes() << 5) | Math.floor(d.getUTCSeconds() / 2);
    const date = ((d.getUTCFullYear() - 1980) << 9) | ((d.getUTCMonth() + 1) << 5) | d.getUTCDate();
    this.stamp = [...u16(time), ...u16(date)];
    // Extended timestamp, for programs that can do better than two seconds of local time.
    this.timeExtra = o.time <= 0x7fffffff ? [...u16(0x5455), ...u16(5), 1, ...u32(o.time)] : [];
  }

  begin(): void {}

  entry(e: ArchiveEntry): void {
    const name = unbin(e.path);
    let flags = 0;
    if (name.some((b) => b > 127)) {
      if (isUtf8(e.path)) flags |= FLAG_UTF8;
      else this.o.warn(`path is not valid UTF-8: ${e.path}`);
    }
    const reg = isReg(e.mode);
    const size = reg || isLnk(e.mode) ? sizeOf(e.body) : 0;
    let method = reg && this.o.level !== 0 && size > 0 && size <= MAX_DEFLATE ? METHOD_DEFLATE : METHOD_STORE;
    let start: Uint8Array = new Uint8Array(0);
    let crc = 0;
    let packed = size;
    const at = this.offset;
    if (e.body instanceof Uint8Array || size === 0) {
      let data = e.body instanceof Uint8Array ? e.body : start;
      start = data;
      crc = this.zlib.crc32(data);
      if (method === METHOD_DEFLATE) {
        const d = this.deflate(data);
        if (d.length < size) data = d;
        else method = METHOD_STORE;
      }
      packed = data.length;
      this.local(name, flags, method, { crc, packed, size });
      this.put(data);
    } else {
      flags |= FLAG_STREAMED;
      this.local(name, flags, method, { crc: 0, packed: method === METHOD_STORE ? size : 0, size });
      const whole: Uint8Array[] = [];
      e.body.pour((data) => {
        if (start.length === 0) start = data.slice(0, 8000);
        crc = this.zlib.crc32(data, crc);
        if (method === METHOD_STORE) this.put(data);
        else whole.push(data);
      });
      if (method === METHOD_DEFLATE) {
        const d = this.deflate(concat(whole));
        packed = d.length;
        this.put(d);
      }
      const width = isBig({ packed, size }) ? u64 : u32;
      this.put(Uint8Array.from([0x50, 0x4b, 7, 8, ...u32(crc), ...width(packed), ...width(size)]));
    }
    const text = (reg || isLnk(e.mode)) && !this.o.isBinary(e.source, start);
    this.remember(name, flags, method, { crc, packed, size }, at, e.mode, text);
  }

  end(): void {
    const start = this.offset;
    for (const d of this.directory) this.put(d);
    const size = this.offset - start;
    if (this.count > MAX16 || start > MAX32) {
      const at = this.offset;
      this.put(Uint8Array.from([0x50, 0x4b, 6, 6, ...u64(44), ...u16(0), ...u16(45), ...u32(0), ...u32(0), ...u64(this.count), ...u64(this.count), ...u64(size), ...u64(start)]));
      this.put(Uint8Array.from([0x50, 0x4b, 6, 7, ...u32(0), ...u64(at), ...u32(1)]));
    }
    const n = u16(Math.min(this.count, MAX16));
    const comment = this.o.commit ?? "";
    this.put(Uint8Array.from([0x50, 0x4b, 5, 6, ...u16(0), ...u16(0), ...n, ...n, ...u32(size), ...u32(Math.min(start, MAX32)), ...u16(comment.length)]));
    this.put(unbin(comment));
  }

  /** The bare compressed data, without the frame that zlib puts around it. */
  private deflate(data: Uint8Array): Uint8Array {
    return this.zlib.deflate(data, this.o.level).subarray(2, -4);
  }

  private local(name: Uint8Array, flags: number, method: number, n: Sizes): void {
    const big = isBig(n);
    const extra = [...this.timeExtra, ...(big ? [...u16(1), ...u16(16), ...u64(n.size), ...u64(n.packed)] : [])];
    const b = [0x50, 0x4b, 3, 4, ...u16(big ? 45 : 10), ...u16(flags), ...u16(method), ...this.stamp, ...u32(n.crc)];
    this.put(Uint8Array.from([...b, ...u32(big ? MAX32 : n.packed), ...u32(big ? MAX32 : n.size), ...u16(name.length), ...u16(extra.length)]));
    this.put(name);
    this.put(Uint8Array.from(extra));
  }

  /** Lay down the entry of the directory that ends the archive. */
  private remember(name: Uint8Array, flags: number, method: number, n: Sizes, at: number, mode: number, text: boolean): void {
    // Only what does not fit into its own field goes to the extra field.
    const wide = [n.size, n.packed, at].filter((x) => x >= MAX32);
    const extra = [...this.timeExtra, ...(wide.length ? [...u16(1), ...u16(wide.length * 8), ...wide.flatMap(u64)] : [])];
    const fit = (x: number): number[] => u32(Math.min(x, MAX32));
    // Permissions only matter where they are not the usual ones.
    const unix = isLnk(mode) || (isReg(mode) && (mode & 0o111) !== 0);
    const attributes = unix ? (isLnk(mode) ? mode | 0o777 : mode) * 65536 : isReg(mode) ? 0 : 16;
    this.directory.push(
      concat([
        Uint8Array.from([0x50, 0x4b, 1, 2, ...u16(unix ? 0x0317 : 0), ...u16(isBig(n) ? 45 : 10), ...u16(flags), ...u16(method), ...this.stamp, ...u32(n.crc), ...fit(n.packed), ...fit(n.size)]),
        Uint8Array.from([...u16(name.length), ...u16(extra.length), ...u16(0), ...u16(0), ...u16(text ? 1 : 0), ...u32(attributes), ...fit(at)]),
        name,
        Uint8Array.from(extra),
      ]),
    );
    this.count++;
  }

  private put(data: Uint8Array): void {
    if (data.length === 0) return;
    this.out(data);
    this.offset += data.length;
  }
}
