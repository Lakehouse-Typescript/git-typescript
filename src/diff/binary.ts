import type { Context } from "../context.js";
import { DeltaIndex } from "../objects/delta.js";
import type { BStr } from "../util/bytes.js";

/** "GIT binary patch" bodies: compressed data in base 85, whole or as a delta. */

const DIGITS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz!#$%&()*+-;<=>?@^_`{|}~";
const VALUES = new Map([...DIGITS].map((c, i) => [c, i]));

export function encode85(data: Uint8Array): BStr {
  let out = "";
  for (let i = 0; i < data.length; i += 4) {
    let v = 0;
    for (let k = 0; k < 4; k++) v = v * 256 + (data[i + k] ?? 0);
    let s = "";
    for (let k = 0; k < 5; k++) {
      s = DIGITS[v % 85]! + s;
      v = Math.floor(v / 85);
    }
    out += s;
  }
  return out;
}

/** `size` bytes from base 85, or null when the text is malformed. */
export function decode85(s: BStr, size: number): Uint8Array | null {
  const out = new Uint8Array(size);
  let at = 0;
  for (let i = 0; at < size; i += 5) {
    let v = 0;
    for (let k = 0; k < 5; k++) {
      const d = VALUES.get(s[i + k] ?? "");
      if (d === undefined) return null;
      v = v * 85 + d;
    }
    if (v > 0xffffffff) return null;
    for (let shift = 24; shift >= 0 && at < size; shift -= 8) out[at++] = (v / 2 ** shift) & 255;
  }
  return out;
}

const LINE = 52;
const lengthMark = (n: number): string => String.fromCharCode(n <= 26 ? n + 64 : n - 26 + 96);
/** Bytes on a line, from its first character; 0 when that is not a length. */
export function lineLength(c: string): number {
  if (c >= "A" && c <= "Z") return c.charCodeAt(0) - 64;
  if (c >= "a" && c <= "z") return c.charCodeAt(0) - 96 + 26;
  return 0;
}

function half(ctx: Context, from: Uint8Array, to: Uint8Array, level: number): BStr {
  const { zlib } = ctx.platform;
  const whole = zlib.deflate(to, level);
  let head = `literal ${to.length}`;
  let body = whole;
  if (from.length && to.length) {
    const delta = new DeltaIndex(from).encode(to, whole.length);
    if (delta) {
      const small = zlib.deflate(delta, level);
      if (small.length < whole.length) {
        head = `delta ${delta.length}`;
        body = small;
      }
    }
  }
  let s = head + "\n";
  for (let i = 0; i < body.length; i += LINE) {
    const part = body.subarray(i, i + LINE);
    s += lengthMark(part.length) + encode85(part) + "\n";
  }
  return s + "\n";
}

export function binaryPatch(ctx: Context, a: Uint8Array, b: Uint8Array, level: number): BStr {
  return "GIT binary patch\n" + half(ctx, a, b, level) + half(ctx, b, a, level);
}
