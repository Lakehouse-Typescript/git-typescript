import type { HashAlgo, ObjectType, Oid } from "../objects/hash.js";
import { packTypeName, PackIndex } from "../objects/pack.js";
import type { BStr } from "../util/bytes.js";
import { fatal, GitError, isMissing, strerror } from "../util/errors.js";
import { readOrNull } from "../util/fsutil.js";
import type { IndexStyle, Place } from "./index-file.js";
import { PackIndexer, type Entry, type IndexOptions } from "./receive.js";

const PIECE = 1 << 20;

/** Read a pack file through an indexer, up to and including its deltas. `shown` is its name for messages. */
export function indexExisting(at: Place, algo: HashAlgo, path: BStr, shown: BStr, o: IndexOptions): PackIndexer {
  const { fs } = at.ctx;
  let fd: number;
  try {
    fd = fs.open(path, "r");
  } catch (e) {
    throw fatal(`could not open '${shown}' for reading: ${strerror(e)}`);
  }
  const x = new PackIndexer(at, algo, o, fd);
  try {
    let read = 0;
    for (;;) {
      const buf = new Uint8Array(PIECE);
      const n = fs.read(fd, buf, 0, PIECE, null);
      if (n === 0) break;
      read += n;
      x.push(buf.subarray(0, n));
    }
    if (x.stream.done && read > x.stream.bytes) throw fatal("pack has junk at the end");
    x.complete();
  } catch (e) {
    x.abort();
    throw e;
  }
  return x;
}

export interface VerifyOptions {
  /** Report every object and how long the delta chains are. */
  stat?: boolean;
  /** Only the lengths of the chains. */
  statOnly?: boolean;
  /** Also compare the .rev file; default when there is one. */
  reverse?: boolean;
}

/** Check a pack and the files that belong to it; throws at the first thing wrong. */
export function verifyPackFile(at: Place, algo: HashAlgo, path: BStr, shown: BStr, o: VerifyOptions): void {
  const { ctx } = at;
  const idxPath = path.slice(0, -5) + ".idx";
  const idxShown = shown.slice(0, -5) + ".idx";
  const style = readStyle(at, algo, idxPath, idxShown);
  const x = indexExisting(at, algo, path, shown, { index: style });
  if (o.stat) showStats(at, x, o.statOnly ?? false);
  compare(x.encodeIndex(), ctx.fs.readFile(idxPath), idxShown);
  const revShown = shown.slice(0, -5) + ".rev";
  const rev = readOrNull(ctx.fs, path.slice(0, -5) + ".rev");
  if (rev && o.reverse !== false) compare(x.encodeReverse(), rev, revShown);
  x.close();
}

/** The version of an index and from where on it uses 64-bit offsets. */
function readStyle(at: Place, algo: HashAlgo, path: BStr, shown: BStr): IndexStyle {
  let idx: PackIndex;
  try {
    idx = new PackIndex(at.ctx.fs, path, algo);
  } catch (e) {
    if (isMissing(e)) throw fatal(`Cannot open existing pack file '${shown}'`);
    if (!(e instanceof GitError)) throw e;
    at.ctx.error(e.message.replace(path, shown));
    throw fatal(`Cannot open existing pack idx file for '${shown}'`);
  }
  // Whatever small offset sits in the wide table tells where the writer was made to start it.
  let bigFrom = 0x80000000;
  if (idx.version === 2) for (const off of idx.wideOffsets()) if (off < bigFrom) bigFrom = off;
  const { version } = idx;
  idx.close();
  return { version, bigFrom };
}

function compare(made: Uint8Array, stored: Uint8Array, shown: BStr): void {
  const n = Math.min(made.length, stored.length);
  if (stored.length < made.length) throw fatal(`${shown}: sha1 file truncated`);
  for (let i = 0; i < n; i++) if (made[i] !== stored[i]) throw fatal(`sha1 file '${shown}' validation error`);
  if (stored.length > made.length) throw fatal(`${shown}: sha1 file has trailing garbage`);
}

function showStats(at: Place, x: PackIndexer, only: boolean): void {
  const { ctx } = at;
  const chains = new Map<number, number>();
  const depths = new Map<Entry, number>();
  let plain = 0;
  let longest = 0;
  const depthOf = (e: Entry): number => {
    const path: Entry[] = [];
    let cur: Entry | null = e;
    while (cur && !depths.has(cur) && cur.base) {
      path.push(cur);
      cur = cur.base;
    }
    let d = cur ? (depths.get(cur) ?? 0) : 0;
    while (path.length > 0) depths.set(path.pop()!, ++d);
    return d;
  };
  for (const e of x.entries) {
    const d = depthOf(e);
    if (d === 0) plain++;
    else chains.set(d, (chains.get(d) ?? 0) + 1);
    longest = Math.max(longest, d);
    if (only) continue;
    const type: ObjectType = packTypeName(e.real);
    const base: Oid | null = e.base ? e.base.oid : null;
    ctx.out(`${e.oid} ${type.padEnd(6)} ${e.size} ${e.end - e.offset} ${e.offset}${base ? ` ${d} ${base}` : ""}\n`);
  }
  const objects = (n: number): string => `${n} object${n === 1 ? "" : "s"}\n`;
  if (plain > 0) ctx.out(`non delta: ${objects(plain)}`);
  for (let d = 1; d <= longest; d++) if (chains.has(d)) ctx.out(`chain length = ${d}: ${objects(chains.get(d)!)}`);
}
