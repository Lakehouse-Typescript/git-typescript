import { toHex } from "../../util/bytes.js";
import type { HashName, Hasher } from "../types.js";

/** SHA-1 and SHA-256 without WebCrypto, whose digest is asynchronous. */

abstract class Block implements Hasher {
  private readonly tail = new Uint8Array(64);
  private fill = 0;
  private total = 0;
  protected abstract readonly state: Int32Array;
  protected abstract compress(data: Uint8Array, at: number): void;

  update(data: Uint8Array): this {
    this.total += data.length;
    let at = 0;
    if (this.fill > 0) {
      const take = Math.min(64 - this.fill, data.length);
      this.tail.set(data.subarray(0, take), this.fill);
      this.fill += take;
      at = take;
      if (this.fill < 64) return this;
      this.compress(this.tail, 0);
      this.fill = 0;
    }
    for (; at + 64 <= data.length; at += 64) this.compress(data, at);
    if (at < data.length) {
      this.tail.set(data.subarray(at));
      this.fill = data.length - at;
    }
    return this;
  }

  digest(): string {
    const t = this.tail;
    t[this.fill++] = 0x80;
    if (this.fill > 56) {
      t.fill(0, this.fill);
      this.compress(t, 0);
      this.fill = 0;
    }
    t.fill(0, this.fill);
    const v = new DataView(t.buffer);
    v.setUint32(56, Math.floor(this.total / 0x20000000));
    v.setUint32(60, (this.total << 3) >>> 0);
    this.compress(t, 0);
    const out = new Uint8Array(this.state.length * 4);
    const o = new DataView(out.buffer);
    this.state.forEach((x, i) => o.setInt32(i * 4, x));
    return toHex(out);
  }
}

const W1 = new Int32Array(80);
class Sha1 extends Block {
  protected readonly state = new Int32Array([0x67452301, 0xefcdab89 | 0, 0x98badcfe | 0, 0x10325476, 0xc3d2e1f0 | 0]);
  protected compress(d: Uint8Array, at: number): void {
    const w = W1;
    for (let i = 0; i < 16; i++, at += 4) w[i] = (d[at]! << 24) | (d[at + 1]! << 16) | (d[at + 2]! << 8) | d[at + 3]!;
    for (let i = 16; i < 80; i++) {
      const x = w[i - 3]! ^ w[i - 8]! ^ w[i - 14]! ^ w[i - 16]!;
      w[i] = (x << 1) | (x >>> 31);
    }
    const s = this.state;
    let a = s[0]!;
    let b = s[1]!;
    let c = s[2]!;
    let e = s[4]!;
    let dd = s[3]!;
    for (let i = 0; i < 80; i++) {
      const f =
        i < 20
          ? ((b & c) | (~b & dd)) + 0x5a827999
          : i < 40
            ? (b ^ c ^ dd) + 0x6ed9eba1
            : i < 60
              ? ((b & c) | (b & dd) | (c & dd)) - 0x70e44324
              : (b ^ c ^ dd) - 0x359d3e2a;
      const t = (((a << 5) | (a >>> 27)) + f + e + w[i]!) | 0;
      e = dd;
      dd = c;
      c = (b << 30) | (b >>> 2);
      b = a;
      a = t;
    }
    s[0] = (s[0]! + a) | 0;
    s[1] = (s[1]! + b) | 0;
    s[2] = (s[2]! + c) | 0;
    s[3] = (s[3]! + dd) | 0;
    s[4] = (s[4]! + e) | 0;
  }
}

let K: Int32Array | null = null;
let H0: Int32Array | null = null;
/** The constants are the fractional parts of roots of the first primes, so derive them. */
function constants(): [Int32Array, Int32Array] {
  if (!K || !H0) {
    K = new Int32Array(64);
    H0 = new Int32Array(8);
    const frac = (n: number, root: 2 | 3): number => {
      // Integer root of n * 2^(32*root), kept exact with BigInt.
      const target = BigInt(n) << BigInt(32 * root);
      let lo = 0n;
      let hi = 1n << 40n;
      while (lo < hi) {
        const mid = (lo + hi + 1n) >> 1n;
        if (mid ** BigInt(root) <= target) lo = mid;
        else hi = mid - 1n;
      }
      return Number(BigInt.asIntN(32, lo));
    };
    let count = 0;
    for (let n = 2; count < 64; n++) {
      let prime = true;
      for (let k = 2; k * k <= n; k++) if (n % k === 0) prime = false;
      if (!prime) continue;
      if (count < 8) H0[count] = frac(n, 2);
      K[count++] = frac(n, 3);
    }
  }
  return [K, H0];
}

const W2 = new Int32Array(64);
class Sha256 extends Block {
  protected readonly state = constants()[1].slice();
  protected compress(d: Uint8Array, at: number): void {
    const w = W2;
    const k = K!;
    for (let i = 0; i < 16; i++, at += 4) w[i] = (d[at]! << 24) | (d[at + 1]! << 16) | (d[at + 2]! << 8) | d[at + 3]!;
    for (let i = 16; i < 64; i++) {
      const x = w[i - 15]!;
      const y = w[i - 2]!;
      const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
      const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) | 0;
    }
    const s = this.state;
    let a = s[0]!, b = s[1]!, c = s[2]!, dd = s[3]!, e = s[4]!, f = s[5]!, g = s[6]!, h = s[7]!;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const t1 = (h + S1 + ((e & f) ^ (~e & g)) + k[i]! + w[i]!) | 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const t2 = (S0 + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      h = g;
      g = f;
      f = e;
      e = (dd + t1) | 0;
      dd = c;
      c = b;
      b = a;
      a = (t1 + t2) | 0;
    }
    s[0] = (s[0]! + a) | 0;
    s[1] = (s[1]! + b) | 0;
    s[2] = (s[2]! + c) | 0;
    s[3] = (s[3]! + dd) | 0;
    s[4] = (s[4]! + e) | 0;
    s[5] = (s[5]! + f) | 0;
    s[6] = (s[6]! + g) | 0;
    s[7] = (s[7]! + h) | 0;
  }
}

export function pureHasher(algo: HashName): Hasher {
  return algo === "sha1" ? new Sha1() : new Sha256();
}

export function pureHash(algo: HashName, ...parts: Uint8Array[]): string {
  const h = pureHasher(algo);
  for (const p of parts) h.update(p);
  return h.digest();
}

export function pureHmac(algo: HashName, key: Uint8Array, data: Uint8Array): string {
  const raw = (hex: string): Uint8Array => Uint8Array.from(hex.match(/../g)!, (x) => parseInt(x, 16));
  if (key.length > 64) key = raw(pureHash(algo, key));
  const pad = (x: number): Uint8Array => {
    const p = new Uint8Array(64).fill(x);
    key.forEach((k, i) => (p[i] = k ^ x));
    return p;
  };
  return pureHash(algo, pad(0x5c), raw(pureHash(algo, pad(0x36), data)));
}
