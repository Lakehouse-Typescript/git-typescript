import type { InflateResult } from "../types.js";

/** Inflate in plain TypeScript: used in the browser, and for small objects in Node. */

export class InflateError extends Error {
  readonly code = "Z_DATA_ERROR";
}
export class InflateTruncated extends Error {
  readonly code = "Z_BUF_ERROR";
  constructor() {
    super("unexpected end of file");
  }
}
/** The stream is sound but does not give the size that was asked for. */
export class InflateSize extends Error {
  readonly code = "Z_BUF_ERROR";
}

export const LEN_BASE = new Uint16Array([3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258, 0, 0]);
export const LEN_EXTRA = new Uint8Array([0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0, 0, 0]);
export const DIST_BASE = new Uint16Array([1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577, 0, 0]);
export const DIST_EXTRA = new Uint8Array([0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13, 0, 0]);
export const CLEN_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

/** Canonical Huffman code: a direct table for short codes, a count walk for long ones. */
export class Huffman {
  readonly table: Uint16Array;
  readonly count = new Uint16Array(16);
  readonly symbol: Uint16Array;
  constructor(
    readonly bits: number,
    maxSymbols: number,
  ) {
    this.table = new Uint16Array(1 << bits);
    this.symbol = new Uint16Array(maxSymbols);
  }
  /** Returns the number of unused codes; negative when over-subscribed. */
  build(lengths: Uint8Array, at: number, n: number): number {
    const { count, symbol, table, bits } = this;
    count.fill(0);
    const end = at + n;
    for (let i = at; i < end; i++) count[lengths[i]!]!++;
    table[0] = 0;
    if (count[0] === n) {
      table.fill(0);
      return 0;
    }
    let left = 1;
    for (let len = 1; len <= 15; len++) {
      left = (left << 1) - count[len]!;
      if (left < 0) return left;
    }
    const offs = OFFS;
    offs[1] = 0;
    for (let len = 1; len < 15; len++) offs[len + 1] = offs[len]! + count[len]!;
    for (let i = at; i < end; i++) {
      const len = lengths[i]!;
      if (len !== 0) symbol[offs[len]!++] = i - at;
    }
    // The table for codes of one length is the one for shorter codes, twice.
    let code = 0;
    let idx = 0;
    for (let len = 1, size = 1; len <= bits; len++, size <<= 1) {
      if (size < 16) for (let i = 0; i < size; i++) table[size + i] = table[i]!;
      else table.copyWithin(size, 0, size);
      for (const last = idx + count[len]!; idx < last; code++) table[REVERSED[code]! >> (REVERSED_BITS - len)] = (symbol[idx++]! << 4) | len;
      code <<= 1;
    }
    return left;
  }

  /** Look up a code that is not in the table, or that the input ends in: symbol and length like in the table. */
  long(hold: number, nb: number): number {
    const { count, symbol } = this;
    let code = 0;
    let first = 0;
    let index = 0;
    for (let len = 1; len <= 15; len++) {
      if (len > nb) throw new InflateTruncated();
      code |= (hold >>> (len - 1)) & 1;
      const c = count[len]!;
      if (code - c < first) return (symbol[index + (code - first)]! << 4) | len;
      index += c;
      first = (first + c) << 1;
      code <<= 1;
    }
    throw new InflateError("invalid code");
  }
}

/** Codes of up to nine bits, back to front. */
const REVERSED_BITS = 9;
const REVERSED = (() => {
  const t = new Uint16Array(1 << REVERSED_BITS);
  for (let i = 1; i < t.length; i++) t[i] = (t[i >> 1]! >> 1) | ((i & 1) << (REVERSED_BITS - 1));
  return t;
})();
const OFFS = new Uint16Array(16);
const LENGTHS = new Uint8Array(320);
const dynLen = new Huffman(9, 288);
const dynDist = new Huffman(7, 32);
const DYNAMIC = [dynLen, dynDist] as const;
const codeLen = new Huffman(7, 19);
let fixedLen: Huffman | null = null;
let fixedDist: Huffman | null = null;

export function fixed(): [Huffman, Huffman] {
  if (!fixedLen) {
    const l = new Uint8Array(288);
    l.fill(8, 0, 144);
    l.fill(9, 144, 256);
    l.fill(7, 256, 280);
    l.fill(8, 280, 288);
    fixedLen = new Huffman(9, 288);
    fixedLen.build(l, 0, 288);
    const d = new Uint8Array(30).fill(5);
    fixedDist = new Huffman(7, 32);
    fixedDist.build(d, 0, 30);
  }
  return [fixedLen, fixedDist!];
}

/** Decode a zlib stream that starts at input[0]. With `stopAt`, return early once that much is out. */
export function inflateRaw(input: Uint8Array, size?: number, stopAt?: number): InflateResult {
  const inLen = input.length;
  if (inLen < 2) throw new InflateTruncated();
  const cmf = input[0]!;
  if ((cmf & 15) !== 8 || ((cmf << 8) | input[1]!) % 31 !== 0) throw new InflateError("incorrect header check");
  if (input[1]! & 32) throw new InflateError("need dictionary");
  const r = inflateDeflate(input, 2, size, stopAt);
  if (stopAt !== undefined && (r.data.length >= stopAt || r.consumed < 0)) return r;
  if (r.consumed + 4 > inLen) {
    if (stopAt !== undefined) return { data: r.data, consumed: -1 };
    throw new InflateTruncated();
  }
  const p = r.consumed;
  const want = ((input[p]! << 24) | (input[p + 1]! << 16) | (input[p + 2]! << 8) | input[p + 3]!) >>> 0;
  if (adler32(r.data) !== want) throw new InflateError("incorrect data check");
  return { data: r.data, consumed: p + 4 };
}

/** Where a decoder is in its input. */
class Bits {
  hold = 0;
  count = 0;
  constructor(
    readonly input: Uint8Array,
    public at: number,
  ) {}

  take(n: number): number {
    while (this.count < n) {
      if (this.at >= this.input.length) throw new InflateTruncated();
      this.hold |= this.input[this.at++]! << this.count;
      this.count += 8;
    }
    const v = this.hold & ((1 << n) - 1);
    this.hold >>>= n;
    this.count -= n;
    return v;
  }
  /** Go back to the start of the byte after the last one that was looked at. */
  align(): void {
    this.at -= this.count >> 3;
    this.hold = 0;
    this.count = 0;
  }
}

/** Read the codes a block brings along into `dynLen` and `dynDist`. */
function readCodes(b: Bits): void {
  const nlen = b.take(5) + 257;
  const ndist = b.take(5) + 1;
  const ncode = b.take(4) + 4;
  if (nlen > 286 || ndist > 30) throw new InflateError("too many length or distance symbols");
  const L = LENGTHS;
  L.fill(0, 0, 19);
  for (let i = 0; i < ncode; i++) L[CLEN_ORDER[i]!] = b.take(3);
  if (codeLen.build(L, 0, 19) !== 0) throw new InflateError("invalid code lengths set");
  const { input } = b;
  const { table } = codeLen;
  let { hold, count: nb, at: ip } = b;
  const all = nlen + ndist;
  let i = 0;
  while (i < all) {
    // Peek without demanding more input than the code really needs.
    while (nb < 15 && ip < input.length) {
      hold |= input[ip++]! << nb;
      nb += 8;
    }
    const e = table[hold & 127]!;
    if (e === 0 || (e & 15) > nb) throw new InflateTruncated();
    hold >>>= e & 15;
    nb -= e & 15;
    const sym = e >> 4;
    if (sym < 16) {
      L[i++] = sym;
      continue;
    }
    if (sym === 16 && i === 0) throw new InflateError("invalid bit length repeat");
    const prev = sym === 16 ? L[i - 1]! : 0;
    const extra = sym === 16 ? 2 : sym === 17 ? 3 : 7;
    if (nb < extra) throw new InflateTruncated();
    let rep = (sym === 18 ? 11 : 3) + (hold & ((1 << extra) - 1));
    hold >>>= extra;
    nb -= extra;
    if (i + rep > all) throw new InflateError("invalid bit length repeat");
    while (rep-- > 0) L[i++] = prev;
  }
  b.hold = hold;
  b.count = nb;
  b.at = ip;
  if (L[256] === 0) throw new InflateError("invalid code -- missing end-of-block");
  const left = dynLen.build(L, 0, nlen);
  if (left !== 0 && (left < 0 || nlen !== dynLen.count[0]! + dynLen.count[1]!)) throw new InflateError("invalid literal/lengths set");
  const spare = dynDist.build(L, nlen, ndist);
  if (spare !== 0 && (spare < 0 || ndist !== dynDist.count[0]! + dynDist.count[1]!)) throw new InflateError("invalid distances set");
}

/** Decode a bare deflate stream (RFC 1951) from `pos`; `consumed` is an absolute position. With `stopAt`, input that ends early gives what there is and a negative `consumed`. */
export function inflateDeflate(input: Uint8Array, pos: number, size?: number, stopAt = Infinity): InflateResult {
  const inLen = input.length;
  const enough = Math.min(stopAt, 0x7fffffff);
  const exact = size !== undefined;
  const b = new Bits(input, pos);
  let out = new Uint8Array(exact ? size : Math.max(256, (inLen - pos) * 4));
  let op = 0;
  const grow = (from: Uint8Array, used: number, n: number): Uint8Array<ArrayBuffer> => {
    if (exact) throw new InflateSize("output larger than expected");
    let s = from.length * 2;
    while (s < used + n) s *= 2;
    const next = new Uint8Array(s);
    next.set(from);
    return next;
  };

  try {
    for (let last = 0; last === 0; ) {
      last = b.take(1);
      const type = b.take(2);
      if (op >= enough) return { data: out.subarray(0, op), consumed: b.at };
      if (type === 3) throw new InflateError("invalid block type");
      if (type === 0) {
        b.align();
        let ip = b.at;
        if (ip + 4 > inLen) throw new InflateTruncated();
        const len = input[ip]! | (input[ip + 1]! << 8);
        if (((input[ip + 2]! | (input[ip + 3]! << 8)) ^ 0xffff) !== len) throw new InflateError("invalid stored block lengths");
        ip += 4;
        const there = Math.min(len, inLen - ip);
        if (op + there > out.length) out = grow(out, op, there);
        out.set(input.subarray(ip, ip + there), op);
        op += there;
        b.at = ip + there;
        if (there < len) throw new InflateTruncated();
        continue;
      }
      if (type === 2) readCodes(b);
      const [lens, dists] = type === 1 ? fixed() : DYNAMIC;
      const lenTable = lens.table;
      const distTable = dists.table;
      let { hold, count: nb, at: ip } = b;
      let to = out;
      let room = to.length;
      for (;;) {
        if (nb < 16) {
          if (ip + 1 < inLen) {
            hold |= (input[ip]! | (input[ip + 1]! << 8)) << nb;
            ip += 2;
            nb += 16;
          } else if (ip < inLen) {
            hold |= input[ip++]! << nb;
            nb += 8;
          }
        }
        let e = lenTable[hold & 511]!;
        if (e === 0 || (e & 15) > nb) e = lens.long(hold, nb);
        hold >>>= e & 15;
        nb -= e & 15;
        let sym = e >> 4;
        if (sym < 256) {
          if (op === room) {
            to = out = grow(to, op, 1);
            room = to.length;
          }
          to[op++] = sym;
          if (op >= enough) return { data: to.subarray(0, op), consumed: ip };
          continue;
        }
        if (sym === 256) break;
        sym -= 257;
        if (sym >= 29) throw new InflateError("invalid literal/length code");
        let len = LEN_BASE[sym]!;
        let extra = LEN_EXTRA[sym]!;
        while (nb < 20 && ip < inLen) {
          hold |= input[ip++]! << nb;
          nb += 8;
        }
        if (extra > nb) throw new InflateTruncated();
        len += hold & ((1 << extra) - 1);
        hold >>>= extra;
        nb -= extra;
        e = distTable[hold & 127]!;
        if (e === 0 || (e & 15) > nb) e = dists.long(hold, nb);
        hold >>>= e & 15;
        nb -= e & 15;
        const code = e >> 4;
        if (code >= 30) throw new InflateError("invalid distance code");
        extra = DIST_EXTRA[code]!;
        while (nb < extra) {
          if (ip >= inLen) throw new InflateTruncated();
          hold |= input[ip++]! << nb;
          nb += 8;
        }
        const dist = DIST_BASE[code]! + (hold & ((1 << extra) - 1));
        hold >>>= extra;
        nb -= extra;
        if (dist > op) throw new InflateError("invalid distance too far back");
        if (op + len > room) {
          to = out = grow(to, op, len);
          room = to.length;
        }
        let from = op - dist;
        if (len > 32 && dist >= len) {
          to.copyWithin(op, from, from + len);
          op += len;
        } else for (const stop = op + len; op < stop; ) to[op++] = to[from++]!;
      }
      b.hold = hold;
      b.count = nb;
      b.at = ip;
    }
  } catch (e) {
    if (stopAt !== Infinity && e instanceof InflateTruncated) return { data: out.subarray(0, op), consumed: -1 };
    throw e;
  }
  b.align();
  if (exact && op !== size) throw new InflateSize("output shorter than expected");
  return { data: op === out.length ? out : out.subarray(0, op), consumed: b.at };
}

export function adler32(data: Uint8Array, seed = 1): number {
  let a = seed & 0xffff;
  let b = seed >>> 16;
  for (let i = 0; i < data.length; ) {
    const end = Math.min(i + 3800, data.length);
    for (; i < end; i++) {
      a += data[i]!;
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

let crcTable: Uint32Array | null = null;
export function crc32(data: Uint8Array, seed = 0): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256 * 4);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
    for (let n = 0; n < 256; n++) {
      let c = crcTable[n]!;
      for (let t = 1; t < 4; t++) {
        c = crcTable[c & 255]! ^ (c >>> 8);
        crcTable[t * 256 + n] = c >>> 0;
      }
    }
  }
  const T = crcTable;
  let c = ~seed >>> 0;
  let i = 0;
  for (const end = data.length - 3; i < end; i += 4) {
    c ^= data[i]! | (data[i + 1]! << 8) | (data[i + 2]! << 16) | (data[i + 3]! << 24);
    c = T[768 + (c & 255)]! ^ T[512 + ((c >>> 8) & 255)]! ^ T[256 + ((c >>> 16) & 255)]! ^ T[c >>> 24]!;
  }
  for (; i < data.length; i++) c = T[(c ^ data[i]!) & 255]! ^ (c >>> 8);
  return ~c >>> 0;
}
