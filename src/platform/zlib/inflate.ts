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
    for (let i = 0; i < n; i++) count[lengths[at + i]!]!++;
    table.fill(0);
    if (count[0] === n) return 0;
    let left = 1;
    for (let len = 1; len <= 15; len++) {
      left = (left << 1) - count[len]!;
      if (left < 0) return left;
    }
    const offs = OFFS;
    offs[1] = 0;
    for (let len = 1; len < 15; len++) offs[len + 1] = offs[len]! + count[len]!;
    for (let i = 0; i < n; i++) if (lengths[at + i] !== 0) symbol[offs[lengths[at + i]!]!++] = i;
    let code = 0;
    let idx = 0;
    const size = 1 << bits;
    for (let len = 1; len <= bits; len++) {
      for (let c = count[len]!; c > 0; c--, code++) {
        let rev = 0;
        for (let b = 0, v = code; b < len; b++, v >>= 1) rev = (rev << 1) | (v & 1);
        const entry = (symbol[idx++]! << 4) | len;
        for (let k = rev; k < size; k += 1 << len) table[k] = entry;
      }
      code <<= 1;
    }
    return left;
  }
}

const OFFS = new Uint16Array(16);
const LENGTHS = new Uint8Array(320);
const dynLen = new Huffman(9, 288);
const dynDist = new Huffman(7, 32);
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

/** Decode a bare deflate stream (RFC 1951) from `pos`; `consumed` is an absolute position. With `stopAt`, input that ends early gives what there is and a negative `consumed`. */
export function inflateDeflate(input: Uint8Array, pos: number, size?: number, stopAt = Infinity): InflateResult {
  const inLen = input.length;
  let out = new Uint8Array(size !== undefined ? size : Math.max(256, (inLen - pos) * 4));
  const exact = size !== undefined;
  let op = 0;
  let hold = 0;
  let nb = 0;
  let ip = pos;

  const need = (n: number): void => {
    while (nb < n) {
      if (ip >= inLen) throw new InflateTruncated();
      hold |= input[ip++]! << nb;
      nb += 8;
    }
  };
  const bits = (n: number): number => {
    need(n);
    const v = hold & ((1 << n) - 1);
    hold >>>= n;
    nb -= n;
    return v;
  };
  const grow = (n: number): void => {
    if (exact) throw new InflateSize("output larger than expected");
    let s = out.length * 2;
    while (s < op + n) s *= 2;
    const next = new Uint8Array(s);
    next.set(out);
    out = next;
  };
  const decode = (h: Huffman): number => {
    // Peek without demanding more input than the code really needs.
    while (nb < 15 && ip < inLen) {
      hold |= input[ip++]! << nb;
      nb += 8;
    }
    const e = h.table[hold & ((1 << h.bits) - 1)]!;
    if (e !== 0) {
      const l = e & 15;
      if (l > nb) throw new InflateTruncated();
      hold >>>= l;
      nb -= l;
      return e >> 4;
    }
    let code = 0;
    let first = 0;
    let index = 0;
    for (let len = 1; len <= 15; len++) {
      if (len > nb) throw new InflateTruncated();
      code |= (hold >>> (len - 1)) & 1;
      const c = h.count[len]!;
      if (code - c < first) {
        hold >>>= len;
        nb -= len;
        return h.symbol[index + (code - first)]!;
      }
      index += c;
      first = (first + c) << 1;
      code <<= 1;
    }
    throw new InflateError("invalid code");
  };

  const run = (): InflateResult => {
    for (;;) {
      const last = bits(1);
      const type = bits(2);
      if (op >= stopAt) return { data: out.subarray(0, op), consumed: ip };
      if (type === 0) {
        ip -= nb >> 3;
        hold = 0;
        nb = 0;
        if (ip + 4 > inLen) throw new InflateTruncated();
        const len = input[ip]! | (input[ip + 1]! << 8);
        if (((input[ip + 2]! | (input[ip + 3]! << 8)) ^ 0xffff) !== len) throw new InflateError("invalid stored block lengths");
        ip += 4;
        const there = Math.min(len, inLen - ip);
        if (op + there > out.length) grow(there);
        out.set(input.subarray(ip, ip + there), op);
        op += there;
        ip += there;
        if (there < len) throw new InflateTruncated();
      } else if (type === 3) {
        throw new InflateError("invalid block type");
      } else {
        let lt: Huffman;
        let dt: Huffman;
        if (type === 1) {
          [lt, dt] = fixed();
        } else {
          const nlen = bits(5) + 257;
          const ndist = bits(5) + 1;
          const ncode = bits(4) + 4;
          if (nlen > 286 || ndist > 30) throw new InflateError("too many length or distance symbols");
          const L = LENGTHS;
          L.fill(0, 0, 19);
          for (let i = 0; i < ncode; i++) L[CLEN_ORDER[i]!] = bits(3);
          if (codeLen.build(L, 0, 19) !== 0) throw new InflateError("invalid code lengths set");
          let i = 0;
          while (i < nlen + ndist) {
            const sym = decode(codeLen);
            if (sym < 16) {
              L[i++] = sym;
            } else {
              let prev = 0;
              let rep: number;
              if (sym === 16) {
                if (i === 0) throw new InflateError("invalid bit length repeat");
                prev = L[i - 1]!;
                rep = 3 + bits(2);
              } else if (sym === 17) rep = 3 + bits(3);
              else rep = 11 + bits(7);
              if (i + rep > nlen + ndist) throw new InflateError("invalid bit length repeat");
              while (rep--) L[i++] = prev;
            }
          }
          if (L[256] === 0) throw new InflateError("invalid code -- missing end-of-block");
          const a = dynLen.build(L, 0, nlen);
          if (a !== 0 && (a < 0 || nlen !== dynLen.count[0]! + dynLen.count[1]!)) throw new InflateError("invalid literal/lengths set");
          const b = dynDist.build(L, nlen, ndist);
          if (b !== 0 && (b < 0 || ndist !== dynDist.count[0]! + dynDist.count[1]!)) throw new InflateError("invalid distances set");
          lt = dynLen;
          dt = dynDist;
        }
        const ltab = lt.table;
        const lmask = (1 << lt.bits) - 1;
        for (;;) {
          while (nb < 15 && ip < inLen) {
            hold |= input[ip++]! << nb;
            nb += 8;
          }
          const e = ltab[hold & lmask]!;
          let sym: number;
          if (e !== 0 && (e & 15) <= nb) {
            hold >>>= e & 15;
            nb -= e & 15;
            sym = e >> 4;
          } else {
            sym = decode(lt);
          }
          if (sym < 256) {
            if (op === out.length) grow(1);
            out[op++] = sym;
            if (op >= stopAt) return { data: out.subarray(0, op), consumed: ip };
          } else if (sym === 256) {
            break;
          } else {
            sym -= 257;
            if (sym >= 29) throw new InflateError("invalid literal/length code");
            let len = LEN_BASE[sym]!;
            const le = LEN_EXTRA[sym]!;
            if (le) len += bits(le);
            const ds = decode(dt);
            if (ds >= 30) throw new InflateError("invalid distance code");
            let dist = DIST_BASE[ds]!;
            const de = DIST_EXTRA[ds]!;
            if (de) dist += bits(de);
            if (dist > op) throw new InflateError("invalid distance too far back");
            if (op + len > out.length) grow(len);
            let from = op - dist;
            if (dist >= len && len > 16) {
              out.copyWithin(op, from, from + len);
              op += len;
            } else {
              while (len--) out[op++] = out[from++]!;
            }
          }
        }
      }
      if (last) break;
    }
    ip -= nb >> 3;
    if (exact && op !== size) throw new InflateSize("output shorter than expected");
    return { data: op === out.length ? out : out.subarray(0, op), consumed: ip };
  };
  if (stopAt === Infinity) return run();
  try {
    return run();
  } catch (e) {
    if (e instanceof InflateTruncated) return { data: out.subarray(0, op), consumed: -1 };
    throw e;
  }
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
