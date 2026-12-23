import type { WindowedFile } from "../objects/window.js";
import { putU32, putU64, toHex, u32, u64 } from "./bytes.js";

/** Files that consist of a header, a table of contents, chunks named by four letters, and a checksum. */

export interface Chunk {
  at: number;
  size: number;
}

const ROW = 12;
const idOf = (name: string): number => [...name].reduce((n, c) => n * 256 + c.charCodeAt(0), 0);
const hex = (n: number): string => n.toString(16);

/**
 * Read the table of contents at `at`. Returns what is wrong as text when it makes
 * no sense. `end` is where the closing checksum starts, `align` what offsets are multiples of.
 */
export function readChunks(file: WindowedFile, at: number, count: number, end: number, align = 4): Map<number, Chunk> | string {
  const out = new Map<number, Chunk>();
  const table = file.slice(at, (count + 1) * ROW);
  const row = (i: number): { id: number; off: number } => {
    const from = i * ROW;
    if (from + ROW > table.length) return { id: 0, off: 0 };
    return { id: u32(table, from), off: u64(table, from + 4) };
  };
  // Not from the number, which may be too large to be exact.
  const shown = (i: number): string => toHex(table, i * ROW + 4, (i + 1) * ROW).replace(/^0+(?=.)/, "");
  for (let i = 0; i < count; i++) {
    const { id, off } = row(i);
    if (id === 0) return "terminating chunk id appears earlier than expected";
    if (off % align !== 0) return `chunk id ${hex(id)} not ${align}-byte aligned`;
    const next = row(i + 1).off;
    if (next < off || next > end) return `improper chunk offset(s) ${shown(i)} and ${shown(i + 1)}`;
    if (out.has(id)) return `duplicate chunk ID ${hex(id)} found`;
    out.set(id, { at: off, size: next - off });
  }
  const last = row(count).id;
  return last === 0 ? out : `final chunk has non-zero id ${hex(last)}`;
}

export const chunkOf = (chunks: ReadonlyMap<number, Chunk>, name: string): Chunk | undefined => chunks.get(idOf(name));

/** The table of contents and the chunks, to follow a header of `at` bytes. */
export function layChunks(at: number, chunks: readonly { name: string; data: Uint8Array }[]): Uint8Array[] {
  const table = new Uint8Array((chunks.length + 1) * ROW);
  let off = at + table.length;
  chunks.forEach(({ name, data }, i) => {
    putU32(table, i * ROW, idOf(name));
    putU64(table, i * ROW + 4, off);
    off += data.length;
  });
  putU64(table, chunks.length * ROW + 4, off);
  return [table, ...chunks.map((c) => c.data)];
}
