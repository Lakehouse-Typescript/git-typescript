/** Type and size in front of a pack entry. */
export function entryHeader(code: number, size: number): Uint8Array {
  const out: number[] = [];
  let c = (code << 4) | (size % 16);
  size = Math.floor(size / 16);
  while (size > 0) {
    out.push(c | 0x80);
    c = size % 128;
    size = Math.floor(size / 128);
  }
  out.push(c);
  return Uint8Array.from(out);
}

/** Distance back to the base of an offset delta. */
export function offsetBytes(distance: number): Uint8Array {
  const out = [distance % 128];
  while ((distance = Math.floor(distance / 128)) > 0) {
    distance--;
    out.push(0x80 | (distance % 128));
  }
  return Uint8Array.from(out.reverse());
}

/** The `--pack_header=<version>,<count>` by which a server hands over what it has read. */
export function parseHeaderOption(v: string): { version: number; count: number } | null {
  const m = /^(\d+),(\d+)$/.exec(v);
  return m && { version: Number(m[1]), count: Number(m[2]) };
}
