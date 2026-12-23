import { adler32, crc32, inflateDeflate } from "./inflate.js";

/** Deflate in plain TypeScript for the browser: hash chains, lazy matching, dynamic Huffman codes. */

const MIN = 3;
const MAX = 258;
const WSIZE = 32768;

const LEN_CODE = new Uint8Array(259);
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CLEN_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
for (let c = 0, l = 3; l <= MAX; l++) {
  while (c < 28 && LEN_BASE[c + 1]! <= l) c++;
  LEN_CODE[l] = c;
}
function distCode(d: number): number {
  let lo = 0;
  let hi = 29;
  while (lo < hi) {
    const m = (lo + hi + 1) >> 1;
    if (DIST_BASE[m]! <= d) lo = m;
    else hi = m - 1;
  }
  return lo;
}

class BitWriter {
  buf: Uint8Array;
  pos = 0;
  private hold = 0;
  private nb = 0;
  constructor(size: number) {
    this.buf = new Uint8Array(size);
  }
  private room(n: number): void {
    if (this.pos + n <= this.buf.length) return;
    const next = new Uint8Array(Math.max(this.buf.length * 2, this.pos + n));
    next.set(this.buf);
    this.buf = next;
  }
  bits(v: number, n: number): void {
    this.hold |= v << this.nb;
    this.nb += n;
    while (this.nb >= 8) {
      this.room(1);
      this.buf[this.pos++] = this.hold & 255;
      this.hold >>>= 8;
      this.nb -= 8;
    }
  }
  align(): void {
    if (this.nb > 0) {
      this.room(1);
      this.buf[this.pos++] = this.hold & 255;
      this.hold = 0;
      this.nb = 0;
    }
  }
  bytes(b: Uint8Array): void {
    this.room(b.length);
    this.buf.set(b, this.pos);
    this.pos += b.length;
  }
}

/** Length-limited Huffman code lengths by the package-merge idea, done with a simple heuristic repair. */
function codeLengths(freq: Uint32Array, n: number, limit: number): Uint8Array {
  const lens = new Uint8Array(n);
  const syms: number[] = [];
  for (let i = 0; i < n; i++) if (freq[i]! > 0) syms.push(i);
  if (syms.length === 0) return lens;
  if (syms.length === 1) {
    lens[syms[0]!] = 1;
    return lens;
  }
  syms.sort((a, b) => freq[a]! - freq[b]! || a - b);
  const m = syms.length;
  const weight = new Float64Array(2 * m);
  const parent = new Int32Array(2 * m);
  for (let i = 0; i < m; i++) weight[i] = freq[syms[i]!]!;
  let leaf = 0;
  let node = m;
  for (let next = m; next < 2 * m - 1; next++) {
    const take = (): number => (leaf < m && (node >= next || weight[leaf]! <= weight[node]!) ? leaf++ : node++);
    const a = take();
    const b = take();
    weight[next] = weight[a]! + weight[b]!;
    parent[a] = next;
    parent[b] = next;
  }
  const depth = new Uint8Array(2 * m);
  const count = new Uint32Array(limit + 1);
  for (let i = 2 * m - 3; i >= 0; i--) {
    const d = depth[parent[i]!]! + 1;
    depth[i] = d;
    if (i < m) count[Math.min(d, limit)]!++;
  }
  let total = 0;
  for (let l = 1; l <= limit; l++) total += count[l]! * 2 ** (limit - l);
  while (total > 2 ** limit) {
    count[limit]!--;
    for (let l = limit - 1; l > 0; l--) {
      if (count[l]! > 0) {
        count[l]!--;
        count[l + 1]! += 2;
        break;
      }
    }
    total--;
  }
  let at = 0;
  for (let l = limit; l > 0; l--) for (let c = count[l]!; c > 0; c--) lens[syms[at++]!] = l;
  return lens;
}

function codes(lens: Uint8Array): Uint16Array {
  const count = new Uint16Array(16);
  for (const l of lens) count[l]!++;
  count[0] = 0;
  const next = new Uint16Array(16);
  for (let l = 1, c = 0; l < 16; l++) {
    c = (c + count[l - 1]!) << 1;
    next[l] = c;
  }
  const out = new Uint16Array(lens.length);
  for (let i = 0; i < lens.length; i++) {
    const l = lens[i]!;
    if (!l) continue;
    let v = next[l]!++;
    let r = 0;
    for (let b = 0; b < l; b++, v >>= 1) r = (r << 1) | (v & 1);
    out[i] = r;
  }
  return out;
}

const LEVELS: [chain: number, nice: number, lazy: boolean][] = [
  [0, 0, false],
  [4, 8, false],
  [6, 16, false],
  [12, 32, false],
  [16, 16, true],
  [32, 32, true],
  [128, 128, true],
  [256, 128, true],
  [1024, 258, true],
  [4096, 258, true],
];

/** Without `last` the end leaves room for more blocks. */
export function deflateBare(data: Uint8Array, level = -1, last = true): Uint8Array {
  const w = new BitWriter(Math.max(64, data.length >> 1));
  const n = data.length;
  if (level < 0) level = 6;
  if (level > 9) level = 9;
  if (level === 0 || n === 0) {
    let at = 0;
    do {
      const len = Math.min(65535, n - at);
      w.bits(last && at + len >= n ? 1 : 0, 1);
      w.bits(0, 2);
      w.align();
      w.bits(len, 16);
      w.bits(~len & 0xffff, 16);
      w.bytes(data.subarray(at, at + len));
      at += len;
    } while (at < n);
    return w.buf.subarray(0, w.pos);
  }
  const [maxChain, nice, lazy] = LEVELS[level]!;
  const hbits = n < 4096 ? 10 : 15;
  const head = new Int32Array(1 << hbits).fill(-1);
  const prev = new Int32Array(Math.min(n, WSIZE));
  const pmask = WSIZE - 1;
  const hash = (i: number): number => (Math.imul(data[i]! | (data[i + 1]! << 8) | (data[i + 2]! << 16), 0x9e3779b1) >>> (32 - hbits)) | 0;

  const LITS = 16384;
  const sym = new Uint32Array(LITS + 2);
  let ns = 0;
  const lf = new Uint32Array(286);
  const df = new Uint32Array(30);
  let blockStart = 0;

  const flush = (end: number, last: boolean): void => {
    lf[256] = 1;
    const ll = codeLengths(lf, 286, 15);
    const dl = codeLengths(df, 30, 15);
    let nl = 286;
    while (nl > 257 && ll[nl - 1] === 0) nl--;
    let nd = 30;
    while (nd > 1 && dl[nd - 1] === 0) nd--;
    if (dl.every((x) => x === 0)) dl[0] = 1;
    const all = new Uint8Array(nl + nd);
    all.set(ll.subarray(0, nl));
    all.set(dl.subarray(0, nd), nl);
    const rle: number[] = [];
    const cf = new Uint32Array(19);
    for (let i = 0; i < all.length; ) {
      const v = all[i]!;
      let run = 1;
      while (i + run < all.length && all[i + run] === v) run++;
      i += run;
      if (v === 0) {
        while (run >= 11) {
          const r = Math.min(run, 138);
          rle.push(18 | ((r - 11) << 8));
          cf[18]!++;
          run -= r;
        }
        if (run >= 3) {
          rle.push(17 | ((run - 3) << 8));
          cf[17]!++;
          run = 0;
        }
      } else {
        rle.push(v);
        cf[v]!++;
        run--;
        while (run >= 3) {
          const r = Math.min(run, 6);
          rle.push(16 | ((r - 3) << 8));
          cf[16]!++;
          run -= r;
        }
      }
      while (run-- > 0) {
        rle.push(v);
        cf[v]!++;
      }
    }
    const cl = codeLengths(cf, 19, 7);
    let nc = 19;
    while (nc > 4 && cl[CLEN_ORDER[nc - 1]!] === 0) nc--;
    let dyn = 14 + nc * 3;
    for (const r of rle) dyn += cl[r & 255]! + ((r & 255) === 16 ? 2 : (r & 255) === 17 ? 3 : (r & 255) === 18 ? 7 : 0);
    let fix = 0;
    for (let i = 0; i < 286; i++) {
      const x = i > 256 ? LEN_EXTRA[i - 257]! : 0;
      dyn += lf[i]! * (ll[i]! + x);
      fix += lf[i]! * ((i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8) + x);
    }
    for (let i = 0; i < 30; i++) {
      dyn += df[i]! * (dl[i]! + DIST_EXTRA[i]!);
      fix += df[i]! * (5 + DIST_EXTRA[i]!);
    }
    const raw = end - blockStart;
    if (raw * 8 + 40 < Math.min(dyn, fix) && raw <= 65535) {
      w.bits(last ? 1 : 0, 1);
      w.bits(0, 2);
      w.align();
      w.bits(raw, 16);
      w.bits(~raw & 0xffff, 16);
      w.bytes(data.subarray(blockStart, end));
    } else {
      let L = ll;
      let D = dl;
      w.bits(last ? 1 : 0, 1);
      if (fix <= dyn) {
        w.bits(1, 2);
        L = new Uint8Array(288);
        for (let i = 0; i < 288; i++) L[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
        D = new Uint8Array(30).fill(5);
      } else {
        w.bits(2, 2);
        w.bits(nl - 257, 5);
        w.bits(nd - 1, 5);
        w.bits(nc - 4, 4);
        for (let i = 0; i < nc; i++) w.bits(cl[CLEN_ORDER[i]!]!, 3);
        const cc = codes(cl);
        for (const r of rle) {
          const s = r & 255;
          w.bits(cc[s]!, cl[s]!);
          if (s === 16) w.bits(r >> 8, 2);
          else if (s === 17) w.bits(r >> 8, 3);
          else if (s === 18) w.bits(r >> 8, 7);
        }
      }
      const LC = codes(L);
      const DC = codes(D);
      for (let i = 0; i < ns; i++) {
        const v = sym[i]!;
        const dist = v >>> 9;
        const x = v & 511;
        if (dist === 0) {
          w.bits(LC[x]!, L[x]!);
        } else {
          const c = LEN_CODE[x]!;
          w.bits(LC[257 + c]!, L[257 + c]!);
          if (LEN_EXTRA[c]) w.bits(x - LEN_BASE[c]!, LEN_EXTRA[c]!);
          const dc = distCode(dist);
          w.bits(DC[dc]!, D[dc]!);
          if (DIST_EXTRA[dc]) w.bits(dist - DIST_BASE[dc]!, DIST_EXTRA[dc]!);
        }
      }
      w.bits(LC[256]!, L[256]!);
    }
    ns = 0;
    lf.fill(0);
    df.fill(0);
    blockStart = end;
  };

  let bestDist = 0;
  const insert = (i: number): void => {
    if (i + 2 >= n) return;
    const h = hash(i);
    prev[i & pmask] = head[h]!;
    head[h] = i;
  };
  const longest = (i: number, min: number): number => {
    if (i + 2 >= n) return 0;
    let best = min;
    let cand = head[hash(i)]!;
    const limit = Math.max(0, i - WSIZE + 1);
    const maxLen = Math.min(MAX, n - i);
    if (maxLen <= best) return 0;
    let chain = maxChain;
    let found = 0;
    while (cand >= limit && chain-- > 0) {
      if (data[cand + best] === data[i + best] && data[cand] === data[i]) {
        let l = 0;
        while (l < maxLen && data[cand + l] === data[i + l]) l++;
        if (l > best) {
          best = l;
          found = l;
          bestDist = i - cand;
          if (l >= nice || l === maxLen) break;
        }
      }
      const p = prev[cand & pmask]!;
      if (p >= cand) break;
      cand = p;
    }
    return found;
  };

  let i = 0;
  while (i < n) {
    let len = longest(i, MIN - 1);
    let dist = bestDist;
    insert(i);
    if (len >= MIN && lazy && len < nice) {
      while (i + 1 < n) {
        const l2 = longest(i + 1, len);
        if (l2 <= len) break;
        sym[ns++] = data[i]!;
        lf[data[i]!]!++;
        i++;
        insert(i);
        len = l2;
        dist = bestDist;
        if (ns >= LITS) flush(i, false);
      }
    }
    if (len >= MIN) {
      sym[ns++] = (dist << 9) | len;
      lf[257 + LEN_CODE[len]!]!++;
      df[distCode(dist)]!++;
      const end = i + len;
      for (let k = i + 1; k < end; k++) insert(k);
      i = end;
    } else {
      sym[ns++] = data[i]!;
      lf[data[i]!]!++;
      i++;
    }
    if (ns >= LITS && i < n) flush(i, false);
  }
  flush(n, last);
  if (!last) {
    // An empty stored block ends at a byte.
    w.bits(0, 3);
    w.align();
    w.bytes(new Uint8Array([0, 0, 255, 255]));
  }
  w.align();
  return w.buf.subarray(0, w.pos);
}

/** The first two bytes of a zlib stream. */
export const zlibHeader = (level: number): Uint8Array => new Uint8Array([0x78, level === 0 || level === 1 ? 0x01 : level > 6 ? 0xda : level > 1 && level < 6 ? 0x5e : 0x9c]);

export function deflateZlib(data: Uint8Array, level = -1): Uint8Array {
  const body = deflateBare(data, level);
  const out = new Uint8Array(body.length + 6);
  out.set(zlibHeader(level));
  out.set(body, 2);
  const a = adler32(data);
  out.set([a >>> 24, (a >>> 16) & 255, (a >>> 8) & 255, a & 255], body.length + 2);
  return out;
}

export function gzip(data: Uint8Array, level = 6): Uint8Array {
  const body = deflateBare(data, level);
  const out = new Uint8Array(body.length + 18);
  out.set([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 3]);
  out.set(body, 10);
  const c = crc32(data);
  const n = data.length >>> 0;
  out.set([c & 255, (c >>> 8) & 255, (c >>> 16) & 255, c >>> 24, n & 255, (n >>> 8) & 255, (n >>> 16) & 255, n >>> 24], body.length + 10);
  return out;
}

export function gunzip(data: Uint8Array): Uint8Array {
  if (data[0] !== 0x1f || data[1] !== 0x8b || data[2] !== 8) throw new Error("not in gzip format");
  const flags = data[3]!;
  let p = 10;
  if (flags & 4) p += 2 + (data[p]! | (data[p + 1]! << 8));
  if (flags & 8) p = data.indexOf(0, p) + 1;
  if (flags & 16) p = data.indexOf(0, p) + 1;
  if (flags & 2) p += 2;
  return inflateDeflate(data, p).data;
}
