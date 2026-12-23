/**
 * Git data is bytes, not text. Inside the library, paths, ref names, config
 * values and messages are "byte strings": JS strings in which every char code
 * is one byte (0-255). They sort like memcmp, survive any encoding and are as
 * cheap as ASCII. Real text is converted at the edges with fromText/toText.
 */
export type BStr = string;

type BufferCtor = typeof import("node:buffer").Buffer;
const NodeBuffer: BufferCtor | undefined = (globalThis as { Buffer?: BufferCtor }).Buffer;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
const strictDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export const EMPTY = new Uint8Array(0);

/** Bytes to byte string. */
export function bin(b: Uint8Array, start = 0, end = b.length): BStr {
  if (start >= end) return "";
  if (NodeBuffer) {
    const v = b as unknown as { latin1Slice?: (s: number, e: number) => string };
    if (v.latin1Slice) return v.latin1Slice(start, end);
    return NodeBuffer.from(b.buffer, b.byteOffset + start, end - start).toString("latin1");
  }
  let out = "";
  for (let i = start; i < end; i += 8192) {
    out += String.fromCharCode.apply(null, b.subarray(i, Math.min(end, i + 8192)) as unknown as number[]);
  }
  return out;
}

/** Byte string to bytes. */
export function unbin(s: BStr): Uint8Array {
  if (NodeBuffer) return NodeBuffer.from(s, "latin1");
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

const nonAscii = /[^\x00-\x7f]/;
export function isAscii(s: string): boolean {
  return !nonAscii.test(s);
}

/** Text (normal JS string) to a UTF-8 byte string. */
export function fromText(s: string): BStr {
  return nonAscii.test(s) ? bin(encoder.encode(s)) : s;
}

/** Byte string to text, reading it as UTF-8. Bad sequences become U+FFFD. */
export function toText(s: BStr): string {
  return nonAscii.test(s) ? decoder.decode(unbin(s)) : s;
}

export function textBytes(s: string): Uint8Array {
  return encoder.encode(s);
}

export function isValidUtf8(s: BStr): boolean {
  if (!nonAscii.test(s)) return true;
  try {
    strictDecoder.decode(unbin(s));
    return true;
  } catch {
    return false;
  }
}

export function concat(parts: readonly Uint8Array[]): Uint8Array {
  if (parts.length === 1) return parts[0]!;
  let n = 0;
  for (const p of parts) n += p.length;
  const out = alloc(n);
  n = 0;
  for (const p of parts) {
    out.set(p, n);
    n += p.length;
  }
  return out;
}

/** Uninitialised where the runtime allows it; callers always fill it. */
export function alloc(n: number): Uint8Array {
  return NodeBuffer ? NodeBuffer.allocUnsafe(n) : new Uint8Array(n);
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  if (NodeBuffer) return NodeBuffer.compare(a, b) === 0;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** memcmp ordering. Byte strings compare correctly with < and >. */
export function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

const HEX: string[] = [];
for (let i = 0; i < 256; i++) HEX.push((i < 16 ? "0" : "") + i.toString(16));

export function toHex(b: Uint8Array, start = 0, end = b.length): string {
  if (NodeBuffer) {
    const v = b as unknown as { hexSlice?: (s: number, e: number) => string };
    if (v.hexSlice) return v.hexSlice(start, end);
  }
  let s = "";
  for (let i = start; i < end; i++) s += HEX[b[i]!];
  return s;
}

function hexVal(c: number): number {
  if (c >= 48 && c <= 57) return c - 48;
  if (c >= 97 && c <= 102) return c - 87;
  if (c >= 65 && c <= 70) return c - 55;
  return -1;
}

export function fromHex(s: string, out: Uint8Array = new Uint8Array(s.length >> 1), at = 0): Uint8Array {
  for (let i = 0, j = at; i + 1 < s.length; i += 2, j++) {
    out[j] = (hexVal(s.charCodeAt(i)) << 4) | hexVal(s.charCodeAt(i + 1));
  }
  return out;
}

export function isHex(s: string): boolean {
  return /^[0-9a-fA-F]+$/.test(s);
}

export function u32(b: Uint8Array, o: number): number {
  return ((b[o]! << 24) | (b[o + 1]! << 16) | (b[o + 2]! << 8) | b[o + 3]!) >>> 0;
}
export function u16(b: Uint8Array, o: number): number {
  return (b[o]! << 8) | b[o + 1]!;
}
export function u64(b: Uint8Array, o: number): number {
  return u32(b, o) * 0x100000000 + u32(b, o + 4);
}
export function putU32(b: Uint8Array, o: number, v: number): void {
  b[o] = (v >>> 24) & 0xff;
  b[o + 1] = (v >>> 16) & 0xff;
  b[o + 2] = (v >>> 8) & 0xff;
  b[o + 3] = v & 0xff;
}
export function putU16(b: Uint8Array, o: number, v: number): void {
  b[o] = (v >>> 8) & 0xff;
  b[o + 1] = v & 0xff;
}
export function putU64(b: Uint8Array, o: number, v: number): void {
  putU32(b, o, Math.floor(v / 0x100000000));
  putU32(b, o + 4, v >>> 0);
}

/** Growable byte sink with big-endian helpers, used by every binary writer. */
export class ByteWriter {
  private buf: Uint8Array;
  length = 0;
  constructor(size = 1024) {
    this.buf = alloc(size);
  }
  private grow(n: number): void {
    const need = this.length + n;
    if (need <= this.buf.length) return;
    let size = this.buf.length * 2;
    while (size < need) size *= 2;
    const next = alloc(size);
    next.set(this.buf.subarray(0, this.length));
    this.buf = next;
  }
  byte(v: number): this {
    this.grow(1);
    this.buf[this.length++] = v;
    return this;
  }
  bytes(b: Uint8Array): this {
    this.grow(b.length);
    this.buf.set(b, this.length);
    this.length += b.length;
    return this;
  }
  str(s: BStr): this {
    this.grow(s.length);
    const b = this.buf;
    let at = this.length;
    for (let i = 0; i < s.length; i++) b[at++] = s.charCodeAt(i);
    this.length = at;
    return this;
  }
  hex(s: string): this {
    this.grow(s.length >> 1);
    fromHex(s, this.buf, this.length);
    this.length += s.length >> 1;
    return this;
  }
  u16(v: number): this {
    this.grow(2);
    putU16(this.buf, this.length, v);
    this.length += 2;
    return this;
  }
  u32(v: number): this {
    this.grow(4);
    putU32(this.buf, this.length, v);
    this.length += 4;
    return this;
  }
  u64(v: number): this {
    this.grow(8);
    putU64(this.buf, this.length, v);
    this.length += 8;
    return this;
  }
  /** Seven bits a byte, most significant first, each further byte adding one: as offsets in packs. */
  varint(v: number): this {
    const out = [v & 0x7f];
    while ((v = Math.floor(v / 128)) > 0) out.push(0x80 | (--v & 0x7f));
    this.grow(out.length);
    for (let i = out.length - 1; i >= 0; i--) this.buf[this.length++] = out[i]!;
    return this;
  }
  /** Overwrite four bytes written earlier, for lengths known only afterwards. */
  patchU32(at: number, v: number): this {
    putU32(this.buf, at, v);
    return this;
  }
  /** View of what was written. Valid until the next write. */
  view(): Uint8Array {
    return this.buf.subarray(0, this.length);
  }
  done(): Uint8Array {
    return this.buf.slice(0, this.length);
  }
}

/** Split into lines, each keeping its "\n"; the last may lack one. */
export function splitLines(s: BStr): BStr[] {
  const out: BStr[] = [];
  let at = 0;
  while (at < s.length) {
    let nl = s.indexOf("\n", at);
    nl = nl < 0 ? s.length : nl + 1;
    out.push(s.slice(at, nl));
    at = nl;
  }
  return out;
}

/** Like splitLines but without the newline characters. */
export function lines(s: BStr): BStr[] {
  if (s === "") return [];
  const out = s.split("\n");
  if (out[out.length - 1] === "") out.pop();
  return out;
}

/** Like trim(), but only for the whitespace git knows: trim() would also eat the byte 0xA0 inside UTF-8 text. */
export function trimBytes(s: BStr): BStr {
  return trimEndBytes(trimStartBytes(s));
}
export function trimStartBytes(s: BStr): BStr {
  let i = 0;
  while (i < s.length && isSpaceCode(s.charCodeAt(i))) i++;
  return i ? s.slice(i) : s;
}
export function trimEndBytes(s: BStr): BStr {
  let n = s.length;
  while (n > 0 && isSpaceCode(s.charCodeAt(n - 1))) n--;
  return n < s.length ? s.slice(0, n) : s;
}
/** Space, tab, newline or carriage return. */
export function isSpaceCode(c: number): boolean {
  return c === 32 || c === 9 || c === 10 || c === 13;
}

/** Index of the first item for which `less` is false, over sorted data. */
export function lowerBound(n: number, less: (i: number) => boolean): number {
  let lo = 0;
  let hi = n;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (less(mid)) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
