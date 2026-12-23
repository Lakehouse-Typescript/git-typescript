import { S_IFDIR, S_IFGITLINK, S_IFLNK, S_IFMT, S_IFREG } from "../platform/types.js";
import { bin, ByteWriter, toHex, type BStr } from "../util/bytes.js";
import { fatal, GitError } from "../util/errors.js";
import type { HashAlgo, ObjectType, Oid } from "./hash.js";

export interface TreeEntry {
  mode: number;
  name: BStr;
  oid: Oid;
}

export const MODE_FILE = 0o100644;
export const MODE_EXEC = 0o100755;
export const MODE_LINK = 0o120000;
export const MODE_TREE = 0o040000;
export const MODE_GITLINK = 0o160000;

/** The few modes git stores, from whatever a file or an old tree says. */
export function canonMode(mode: number): number {
  switch (mode & S_IFMT) {
    case S_IFREG: return mode & 0o100 ? MODE_EXEC : MODE_FILE;
    case S_IFLNK: return MODE_LINK;
    case S_IFDIR: return MODE_TREE;
    default: return MODE_GITLINK;
  }
}

export function modeType(mode: number): ObjectType {
  const t = mode & S_IFMT;
  return t === S_IFDIR ? "tree" : t === S_IFGITLINK ? "commit" : "blob";
}

export const modeStr = (mode: number): string => mode.toString(8).padStart(6, "0");

/**
 * Calls `f` for each entry without building a list. "commit" is a submodule;
 * the name lies between `from` and `to`.
 */
export function eachTreeEntry(b: Uint8Array, algo: HashAlgo, tree: Oid, f: (kind: "tree" | "blob" | "commit", oid: Oid, from: number, to: number) => void): void {
  const raw = algo.rawsz;
  const n = b.length;
  let at = 0;
  while (at < n) {
    const first = b[at]!;
    const kind = first === 52 ? "tree" : first === 49 && b[at + 1] === 54 ? "commit" : "blob";
    const sp = b.indexOf(32, at);
    const nul = b.indexOf(0, sp + 1);
    const next = nul + 1 + raw;
    if (sp < 0 || nul < 0 || next > n) throw fatal(`bad tree object ${tree}`, "OBJECT_CORRUPT");
    f(kind, toHex(b, nul + 1, next), sp + 1, nul);
    at = next;
  }
}

/** Decode a tree. Modes are kept as stored; use canonMode to normalise. */
export function parseTree(data: Uint8Array, algo: HashAlgo): TreeEntry[] {
  const out: TreeEntry[] = [];
  const raw = algo.rawsz;
  let at = 0;
  const n = data.length;
  while (at < n) {
    let mode = 0;
    let c = data[at++]!;
    if (c === 32) throw new GitError("OBJECT_CORRUPT", "malformed mode in tree entry");
    while (c !== 32) {
      if (c < 48 || c > 55 || at >= n) throw new GitError("OBJECT_CORRUPT", "malformed mode in tree entry");
      mode = mode * 8 + (c - 48);
      c = data[at++]!;
    }
    const nul = data.indexOf(0, at);
    if (nul < 0 || nul + raw >= n + 0 && nul + 1 + raw > n) throw new GitError("OBJECT_CORRUPT", "too-short tree object");
    if (nul === at) throw new GitError("OBJECT_CORRUPT", "empty filename in tree entry");
    out.push({ mode, name: bin(data, at, nul), oid: toHex(data, nul + 1, nul + 1 + raw) });
    at = nul + 1 + raw;
  }
  return out;
}

/** Tree order: names compare as if directories ended in "/". */
export function compareTreeEntries(a: { name: BStr; mode: number }, b: { name: BStr; mode: number }): number {
  const x = (a.mode & S_IFMT) === S_IFDIR ? a.name + "/" : a.name;
  const y = (b.mode & S_IFMT) === S_IFDIR ? b.name + "/" : b.name;
  return x < y ? -1 : x > y ? 1 : 0;
}

/** Encode entries that are already in tree order. */
export function encodeTree(entries: readonly TreeEntry[]): Uint8Array {
  const w = new ByteWriter(entries.length * 48 + 16);
  for (const e of entries) w.str(`${e.mode.toString(8)} ${e.name}\0`).hex(e.oid);
  return w.done();
}
