import { packBits, ewahSize, readEwah, unpackBits, writeEwah } from "../bitmap/ewah.js";
import { Bits } from "../bitmap/bits.js";
import { bin, ByteWriter, u32, type BStr } from "../util/bytes.js";
import type { IndexEntry } from "./entry.js";

/** What a file system monitor told: entries marked fsmonitorValid did not change up to the token. */
export interface MonitorState {
  token: BStr;
  /** The answer was a list of changes since the last one, so that all else is as it was. */
  complete: boolean;
}

/** Mark the entries that were known to be unchanged. Null when the data makes no sense. */
export function decodeMonitor(b: Uint8Array, entries: readonly IndexEntry[]): MonitorState | null {
  try {
    const version = u32(b, 0);
    let token: BStr;
    let at: number;
    if (version === 1) {
      token = String((BigInt(u32(b, 4)) << 32n) | BigInt(u32(b, 8)));
      at = 12;
    } else {
      if (version !== 2) return null;
      const nul = b.indexOf(0, 4);
      if (nul < 0) return null;
      token = bin(b, 4, nul);
      at = nul + 1;
    }
    const size = u32(b, at);
    const changed = unpackBits(readEwah(b, at + 4, at + 4 + size, entries.length + 64).ewah);
    entries.forEach((e, i) => (e.fsmonitorValid = !changed.has(i)));
    return { token, complete: false };
  } catch {
    return null;
  }
}

export function encodeMonitor(token: BStr, entries: readonly IndexEntry[]): Uint8Array {
  const changed = new Bits();
  let bits = 0;
  entries.forEach((e, i) => {
    if (e.fsmonitorValid) return;
    changed.set(i);
    bits = i + 1;
  });
  const ewah = { ...packBits(changed), bits };
  const packed = new Uint8Array(ewahSize(ewah));
  writeEwah(ewah, packed, 0);
  return new ByteWriter().u32(2).str(token + "\0").u32(packed.length).bytes(packed).done();
}
