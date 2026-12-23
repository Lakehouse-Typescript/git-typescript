import { ByteWriter, toHex, unbin, type BStr } from "../util/bytes.js";

const SHIFTS = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
const SINES = Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32) | 0);

/** MD5 in hex. Only for Digest logins, where servers still ask for it. */
export function md5(text: BStr): string {
  const pad = (55 - (text.length % 64) + 64) % 64;
  const b = new ByteWriter(text.length + pad + 9).bytes(unbin(text)).byte(0x80).bytes(new Uint8Array(pad + 8)).done();
  const view = new DataView(b.buffer, b.byteOffset, b.length);
  view.setUint32(b.length - 8, text.length << 3, true);
  view.setUint32(b.length - 4, Math.floor(text.length / 2 ** 29), true);
  let [a0, b0, c0, d0] = [0x67452301, 0xefcdab89 | 0, 0x98badcfe | 0, 0x10325476];
  for (let at = 0; at < b.length; at += 64) {
    let [a, x, c, d] = [a0, b0, c0, d0] as [number, number, number, number];
    for (let i = 0; i < 64; i++) {
      const round = i >> 4;
      const f = round === 0 ? (x & c) | (~x & d) : round === 1 ? (d & x) | (~d & c) : round === 2 ? x ^ c ^ d : c ^ (x | ~d);
      const g = round === 0 ? i : round === 1 ? (5 * i + 1) % 16 : round === 2 ? (3 * i + 5) % 16 : (7 * i) % 16;
      const sum = (a + f + SINES[i]! + view.getInt32(at + g * 4, true)) | 0;
      const shift = SHIFTS[round * 4 + (i % 4)]!;
      [a, d, c, x] = [d, c, x, (x + ((sum << shift) | (sum >>> (32 - shift)))) | 0];
    }
    [a0, b0, c0, d0] = [(a0 + a) | 0, (b0 + x) | 0, (c0 + c) | 0, (d0 + d) | 0];
  }
  const out = new DataView(new ArrayBuffer(16));
  [a0, b0, c0, d0].forEach((v, i) => out.setInt32(i * 4, v, true));
  return toHex(new Uint8Array(out.buffer));
}
