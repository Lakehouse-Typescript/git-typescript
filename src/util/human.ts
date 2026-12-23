/** 1536 becomes "1.50 KiB": two decimals, and the next unit only above 1024 of the last one. */
export function humanBytes(n: number, rate = false): string {
  const s = rate ? "/s" : "";
  const show = (bits: number, round: number, unit: string): string => {
    const size = 2 ** bits;
    const v = n + round;
    const whole = Math.floor(v / size);
    const cents = Math.floor(((v - whole * size) * 100) / size);
    return `${whole}.${String(cents).padStart(2, "0")} ${unit}${s}`;
  };
  if (n > 2 ** 30) return show(30, 0, "GiB");
  if (n > 2 ** 20) return show(20, 5243, "MiB");
  if (n > 2 ** 10) return show(10, 5, "KiB");
  return `${n} ${n === 1 ? "byte" : "bytes"}${s}`;
}

/** 1536 becomes "1.54" and "k". */
export function humanCount(n: number): [number: string, unit: string] {
  for (const [size, unit] of [[1e9, "G"], [1e6, "M"], [1e3, "k"]] as const) {
    if (n < size) continue;
    const cents = Math.floor((n + size / 200) / (size / 100));
    return [`${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, "0")}`, unit];
  }
  return [String(n), ""];
}

/** The number in "10", "0x20" or "4k"; null when it is none. */
export function byteCount(text: string): number | null {
  const m = /^[ \t\n\v\f\r]*\+?(0[xX][0-9a-fA-F]+|\d+)([kKmMgG]?)$/.exec(text);
  if (!m) return null;
  const n = /^0[0-7]+$/.test(m[1]!) ? parseInt(m[1]!, 8) : Number(m[1]);
  return n * { "": 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3 }[m[2]!.toLowerCase()]!;
}
