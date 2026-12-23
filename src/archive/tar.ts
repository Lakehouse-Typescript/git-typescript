import type { Oid } from "../objects/hash.js";
import { isLnk, isReg } from "../platform/types.js";
import { bin, unbin, type BStr } from "../util/bytes.js";
import type { ArchiveEntry, ArchiveWriter, Body } from "./format.js";

const RECORD = 512;
const BLOCK = RECORD * 20;
/** Largest number that fits into eleven octal digits. */
const LIMIT = 0o77777777777;

interface Header {
  name: BStr;
  prefix?: BStr;
  type: "0" | "2" | "5" | "g" | "x";
  mode: number;
  size: number;
  link?: BStr;
}

/** One line of an extended header; its length counts its own digits. */
function record(key: BStr, value: BStr): BStr {
  const rest = ` ${key}=${value}\n`;
  let size = rest.length + 1;
  while (String(size).length + rest.length !== size) size = String(size).length + rest.length;
  return size + rest;
}

/** Where to cut a path that is too long for the name field; 0 when it cannot be. */
function cut(path: BStr): number {
  const end = path.endsWith("/") ? path.length - 1 : path.length;
  if (end <= 155) return Math.max(0, path.lastIndexOf("/", end - 1));
  return Math.max(0, path.lastIndexOf("/", 155));
}

/** Writes archives in the pax interchange format. */
export class TarWriter implements ArchiveWriter {
  private readonly block = new Uint8Array(BLOCK);
  private at = 0;

  constructor(
    private readonly out: (data: Uint8Array) => void,
    private readonly o: { time: number; umask: number; commit: Oid | null },
  ) {}

  begin(): void {
    const { time, commit } = this.o;
    let text = commit === null ? "" : record("comment", commit);
    if (time > LIMIT) text += record("mtime", String(time));
    if (text !== "") this.special({ name: "pax_global_header", type: "g" }, text);
  }

  entry(e: ArchiveEntry): void {
    const reg = isReg(e.mode);
    const link = isLnk(e.mode);
    let extra = "";
    const h: Header = { name: e.path, type: reg ? "0" : link ? "2" : "5", mode: 0o777, size: 0 };
    if (reg) h.mode = (e.mode | (e.mode & 0o100 ? 0o777 : 0o666)) & 0o777;
    if (!link) h.mode &= ~this.o.umask;
    if (e.path.length > 100) {
      const n = cut(e.path);
      if (n > 0 && e.path.length - n - 1 <= 100) {
        h.prefix = e.path.slice(0, n);
        h.name = e.path.slice(n + 1);
      } else {
        h.name = `${e.oid}.data`;
        extra += record("path", e.path);
      }
    }
    if (link) {
      h.link = bin(e.body as Uint8Array);
      if (h.link.length > 100) {
        extra += record("linkpath", h.link);
        h.link = `see ${e.oid}.paxheader`;
      }
    }
    const size = reg ? sizeOf(e.body) : 0;
    h.size = size;
    if (size > LIMIT) {
      h.size = 0;
      extra += record("size", String(size));
    }
    if (extra !== "") this.special({ name: `${e.oid}.paxheader`, type: "x" }, extra);
    this.header(h);
    if (size === 0) return;
    if (e.body instanceof Uint8Array) this.put(e.body);
    else e.body.pour((data) => this.put(data));
    this.fill(RECORD);
  }

  end(): void {
    this.fill(RECORD);
    const left = BLOCK - this.at;
    // Two empty records mark the end.
    if (left < 2 * RECORD) this.zeros(left);
    this.zeros(BLOCK - this.at);
  }

  private special(h: Pick<Header, "name" | "type">, text: BStr): void {
    this.header({ ...h, mode: 0o666, size: text.length });
    this.put(unbin(text));
    this.fill(RECORD);
  }

  private header(h: Header): void {
    const octal = (n: number, digits: number): BStr => n.toString(8).padStart(digits, "0");
    const b = new Uint8Array(RECORD);
    const set = (at: number, s: BStr): void => b.set(unbin(s), at);
    set(0, h.name);
    set(100, octal(h.mode, 7));
    set(108, octal(0, 7));
    set(116, octal(0, 7));
    set(124, octal(h.size, 11));
    set(136, octal(Math.min(this.o.time, LIMIT), 11));
    set(148, "        ");
    set(156, h.type);
    set(157, h.link ?? "");
    set(257, "ustar\0" + "00");
    set(265, "root");
    set(297, "root");
    set(329, octal(0, 7));
    set(337, octal(0, 7));
    set(345, h.prefix ?? "");
    set(148, octal(b.reduce((sum, x) => sum + x, 0), 7) + "\0");
    this.put(b);
  }

  private put(data: Uint8Array): void {
    for (let from = 0; from < data.length; ) {
      if (this.at === 0 && data.length - from >= BLOCK) {
        const n = Math.floor((data.length - from) / BLOCK) * BLOCK;
        this.out(data.subarray(from, from + n));
        from += n;
        continue;
      }
      const n = Math.min(BLOCK - this.at, data.length - from);
      this.block.set(data.subarray(from, from + n), this.at);
      this.at += n;
      from += n;
      this.flush();
    }
  }

  private flush(): void {
    if (this.at < BLOCK) return;
    this.out(this.block.slice());
    this.at = 0;
  }

  /** Go on at the next multiple of `unit`. */
  private fill(unit: number): void {
    const rest = this.at % unit;
    if (rest) this.zeros(unit - rest);
  }
  private zeros(n: number): void {
    this.block.fill(0, this.at, this.at + n);
    this.at += n;
    this.flush();
  }
}

export const sizeOf = (b: Body): number => (b instanceof Uint8Array ? b.length : b.size);

/** The commit that an archive was made from, as its first header tells. */
export function commitOfTar(start: Uint8Array): Oid | null {
  if (start[156] !== "g".charCodeAt(0)) return null;
  const text = bin(start.subarray(RECORD, 2 * RECORD));
  return /^\d+ comment=([0-9a-f]{64}|[0-9a-f]{40})\n/.exec(text)?.[1] ?? null;
}
