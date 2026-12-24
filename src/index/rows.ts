import type { Oid } from "../objects/hash.js";
import { bin, toHex, u16, u32, type BStr, type ByteWriter } from "../util/bytes.js";
import { fatal, type GitError } from "../util/errors.js";
import type { IndexEntry } from "./entry.js";

/** Where the entries start, after the signature, the version and their number. */
const HEADER = 12;

/** Read the `count` entries of an index file whose extensions and checksum end at `end`. */
export function decodeRows(b: Uint8Array, version: number, count: number, raw: number, end: number): { rows: IndexEntry[]; at: number } {
  const rows: IndexEntry[] = new Array(count);
  let at = HEADER;
  let prev = "";
  for (let i = 0; i < count; i++) {
    const start = at;
    const cut = (): GitError => fatal(`malformed index: entry ${i} runs past the end`, "INDEX_CORRUPT");
    if (start + 42 + raw > end) throw cut();
    const flags = u16(b, at + 40 + raw);
    let ext = 0;
    let p = at + 42 + raw;
    if (flags & 0x4000) {
      if (version < 3) throw fatal("Unknown index entry format 0x4000", "INDEX_CORRUPT");
      ext = u16(b, p);
      p += 2;
      if (ext & ~0x6000) throw fatal(`Unknown index entry format 0x${(ext * 65536).toString(16)}`, "INDEX_CORRUPT");
    }
    let path: BStr;
    if (version === 4) {
      let c = b[p++]!;
      let strip = c & 0x7f;
      while (c & 0x80) {
        c = b[p++]!;
        strip = (strip + 1) * 128 + (c & 0x7f);
      }
      if (strip > prev.length) throw fatal(`malformed name field in the index, near path '${prev}'`, "INDEX_CORRUPT");
      const nul = b.indexOf(0, p);
      if (nul < 0) throw cut();
      path = prev.slice(0, prev.length - strip) + bin(b, p, nul);
      prev = path;
      at = nul + 1;
    } else {
      const len = flags & 0xfff;
      const nul = len === 0xfff ? b.indexOf(0, p) : p + len;
      if (nul < 0 || nul > end) throw cut();
      path = bin(b, p, nul);
      // NUL padding to a multiple of eight, at least one byte.
      at = start + ((nul - start + 8) & ~7);
    }
    if (at > end) throw cut();
    rows[i] = {
      path,
      mode: u32(b, start + 24),
      oid: toHex(b, start + 40, start + 40 + raw),
      stage: (flags >> 12) & 3,
      ctimeSec: u32(b, start),
      ctimeNsec: u32(b, start + 4),
      mtimeSec: u32(b, start + 8),
      mtimeNsec: u32(b, start + 12),
      dev: u32(b, start + 16),
      ino: u32(b, start + 20),
      uid: u32(b, start + 28),
      gid: u32(b, start + 32),
      size: u32(b, start + 36),
      assumeValid: (flags & 0x8000) !== 0,
      skipWorktree: (ext & 0x4000) !== 0,
      intentToAdd: (ext & 0x2000) !== 0,
    };
  }
  return { rows, at };
}

/** Versions 2 and 3 are the same but for flags that only 3 has. */
export function versionFor(version: number, rows: readonly IndexEntry[]): number {
  return version === 4 ? 4 : rows.some((e) => e.skipWorktree || e.intentToAdd) ? 3 : 2;
}

/** The header and the entries of an index file. */
export function encodeRows(w: ByteWriter, rows: readonly IndexEntry[], version: number): void {
  w.u32(0x44495243).u32(version).u32(rows.length);
  let prev = "";
  for (const e of rows) {
    const start = w.length;
    w.u32(e.ctimeSec).u32(e.ctimeNsec).u32(e.mtimeSec).u32(e.mtimeNsec).u32(e.dev).u32(e.ino).u32(e.mode).u32(e.uid).u32(e.gid).u32(e.size).hex(e.oid);
    const ext = (e.skipWorktree ? 0x4000 : 0) | (e.intentToAdd ? 0x2000 : 0);
    w.u16((e.assumeValid ? 0x8000 : 0) | (ext ? 0x4000 : 0) | (e.stage << 12) | Math.min(e.path.length, 0xfff));
    if (ext) w.u16(ext);
    if (version === 4) {
      let same = 0;
      const max = Math.min(prev.length, e.path.length);
      while (same < max && prev.charCodeAt(same) === e.path.charCodeAt(same)) same++;
      let strip = prev.length - same;
      const bytes = [strip & 0x7f];
      while ((strip = Math.floor(strip / 128)) > 0) bytes.unshift(0x80 | (--strip & 0x7f));
      for (const x of bytes) w.byte(x);
      w.str(e.path.slice(same)).byte(0);
      prev = e.path;
    } else {
      w.str(e.path);
      for (let pad = 8 - ((w.length - start) & 7); pad > 0; pad--) w.byte(0);
    }
  }
}

/** Whether two entries for the same path and stage say the same. */
export const sameRow = (a: IndexEntry, b: IndexEntry): boolean =>
  a.oid === b.oid && a.mode === b.mode && a.size === b.size && a.mtimeSec === b.mtimeSec && a.mtimeNsec === b.mtimeNsec &&
  a.ctimeSec === b.ctimeSec && a.ctimeNsec === b.ctimeNsec && a.ino === b.ino && a.dev === b.dev && a.uid === b.uid && a.gid === b.gid &&
  a.assumeValid === b.assumeValid && a.skipWorktree === b.skipWorktree && a.intentToAdd === b.intentToAdd;

/** Trailing checksum of an index file. */
export const checksumOf = (b: Uint8Array, raw: number): Oid => toHex(b, b.length - raw);
