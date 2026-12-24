import { S_IFDIR, S_IFGITLINK, S_IFLNK, S_IFMT, S_IFREG } from "../platform/types.js";
import { bin, ByteWriter, toHex, type BStr } from "../util/bytes.js";
import { fatal, GitError } from "../util/errors.js";
import type { EntrySet } from "./entry-set.js";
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

/** See Repository.tooDeep(). */
export const TOO_DEEP = "exceeded maximum allowed tree depth";

export const modeStr = (mode: number): string => mode.toString(8).padStart(6, "0");

/**
 * Calls `f` for each entry without building a list. "commit" is a submodule;
 * the name lies between `from` and `to`. When `f` returns true the entry goes
 * into `settled`, and those in there are passed over.
 */
export function eachTreeEntry(
  b: Uint8Array,
  algo: HashAlgo,
  f: (kind: "tree" | "blob" | "commit", oid: Oid, from: number, to: number) => boolean | void,
  settled?: EntrySet,
): void {
  const raw = algo.rawsz;
  const n = b.length;
  let at = 0;
  while (at < n) {
    while (b[at] === 48) at++;
    const first = b[at]!;
    const kind = first === 52 ? "tree" : first === 49 && b[at + 1] === 54 ? "commit" : "blob";
    const sp = b.indexOf(32, at);
    const nul = b.indexOf(0, sp + 1);
    const next = nul + 1 + raw;
    if (sp < 0 || nul < 0 || next > n) throw fatal(scanTree(b, algo, () => {})?.message ?? "too-short tree object", "OBJECT_CORRUPT");
    if (!settled?.has(b, nul + 1, first) && f(kind, toHex(b, nul + 1, next), sp + 1, nul)) settled?.add(b, nul + 1, first);
    at = next;
  }
}

/**
 * Calls `f` for the entries of a tree that need not be in order: `id` is where the id starts. Returns null, or
 * what is wrong with it; the entry before the bad one is not passed on then.
 */
export function scanTree(
  b: Uint8Array,
  algo: HashAlgo,
  f: (kind: "tree" | "blob" | "commit", id: number, from: number, to: number) => void,
): { message: string; atOnce: boolean } | null {
  const raw = algo.rawsz;
  const n = b.length;
  const bad = (message: string): { message: string; atOnce: boolean } => ({ message, atOnce: !held });
  let held: { kind: number; at: number; from: number; to: number } | null = null;
  const pass = (): void => {
    if (!held) return;
    const { kind, at, from, to } = held;
    if (kind === S_IFDIR) f("tree", at, from, to);
    else if (kind === S_IFREG || kind === S_IFLNK) f("blob", at, from, to);
    else if (kind === S_IFGITLINK) f("commit", at, from, to);
  };
  let at = 0;
  while (at < n) {
    if (n - at < raw + 3 || b[n - raw - 1] !== 0) return bad("too-short tree object");
    let mode = 0;
    let c = b[at]!;
    if (c === 32) return bad("malformed mode in tree entry");
    for (; c !== 32; c = b[++at]!) {
      if (c < 48 || c > 55) return bad("malformed mode in tree entry");
      mode = mode * 8 + c - 48;
    }
    const nul = b.indexOf(0, ++at);
    if (nul === at) return bad("empty filename in tree entry");
    pass();
    held = { kind: mode & S_IFMT, at: nul + 1, from: at, to: nul };
    at = nul + 1 + raw;
  }
  pass();
  return null;
}

/** Decode a tree. Modes are kept as stored; use canonMode to normalise. */
export function parseTree(data: Uint8Array, algo: HashAlgo): TreeEntry[] {
  const out: TreeEntry[] = [];
  const raw = algo.rawsz;
  let at = 0;
  const n = data.length;
  while (at < n) {
    if (n - at < raw + 3 || data[n - raw - 1] !== 0) throw new GitError("OBJECT_CORRUPT", "too-short tree object");
    let mode = 0;
    let c = data[at++]!;
    if (c === 32) throw new GitError("OBJECT_CORRUPT", "malformed mode in tree entry");
    while (c !== 32) {
      if (c < 48 || c > 55 || at >= n) throw new GitError("OBJECT_CORRUPT", "malformed mode in tree entry");
      mode = mode * 8 + (c - 48);
      c = data[at++]!;
    }
    const nul = data.indexOf(0, at);
    if (nul === at) throw new GitError("OBJECT_CORRUPT", "empty filename in tree entry");
    out.push({ mode, name: bin(data, at, nul), oid: toHex(data, nul + 1, nul + 1 + raw) });
    at = nul + 1 + raw;
  }
  return out;
}

/** The entry of one name, as `parseTree` has it, without decoding the others. */
export function findTreeEntry(b: Uint8Array, algo: HashAlgo, name: BStr): TreeEntry | null {
  const step = algo.rawsz + 1;
  const { length } = b;
  const first = name.charCodeAt(0);
  for (let at = 0; at < length; ) {
    // Modes have five or six digits.
    const from = b[at + 5] === 32 ? at + 6 : at + 7;
    let end = from;
    if (b[from] === first) while (end - from < name.length && b[end] === name.charCodeAt(end - from)) end++;
    const same = end - from === name.length;
    while (b[end] !== 0) if (++end >= length) return search(b, algo, name);
    if (b[from - 1] !== 32 || end === from || end + step > length) return search(b, algo, name);
    if (same && end - from === name.length) return { mode: parseInt(bin(b, at, from - 1), 8), name, oid: toHex(b, end + 1, end + step) };
    at = end + step;
  }
  return null;
}
/** The same for trees that others have written in their own way, or damaged. */
const search = (b: Uint8Array, algo: HashAlgo, name: BStr): TreeEntry | null => parseTree(b, algo).find((e) => e.name === name) ?? null;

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
