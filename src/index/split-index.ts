import { Bits } from "../bitmap/bits.js";
import { ewahSize, packBits, readEwah, unpackBits, writeEwah } from "../bitmap/ewah.js";
import { badVariable, missingValue } from "../config/config.js";
import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { ByteWriter, toHex, u32, type BStr } from "../util/bytes.js";
import { parseExpiry } from "../util/date.js";
import { fatal, GitError, isErrno, strerror } from "../util/errors.js";
import { exists, readDirOrEmpty, removeFile } from "../util/fsutil.js";
import { TempFile } from "../util/tempfile.js";
import type { IndexEntry } from "./entry.js";
import { checksumOf, decodeRows, encodeRows, sameRow, versionFor } from "./rows.js";

const PREFIX = "sharedindex.";

/** A file full of entries that stays as it is, while the index only says what differs from it. */
export interface SharedRows {
  oid: Oid;
  file: Uint8Array;
}

/** What a split index does to the shared rows. */
interface Link {
  gone: Bits;
  replaced: Bits;
}

const corrupt = (): GitError => fatal("index file corrupt", "INDEX_CORRUPT");

const rowsOf = (repo: Repository, file: Uint8Array): IndexEntry[] =>
  decodeRows(file, u32(file, 4), u32(file, 8), repo.algo.rawsz, file.length - repo.algo.rawsz).rows;

/** Put the shared rows and those of the index at `path` together, going by the index's "link" extension. */
export function joinRows(repo: Repository, path: BStr, own: IndexEntry[], link: Uint8Array): { rows: IndexEntry[]; shared: SharedRows | null } {
  const { algo, ctx } = repo;
  if (link.length < algo.rawsz) {
    ctx.error("corrupt link extension (too short)");
    throw corrupt();
  }
  const oid = toHex(link, 0, algo.rawsz);
  if (oid === algo.nullOid) return { rows: own, shared: null };
  const shared = { oid, file: readShared(repo, path, oid) };
  const rows = rowsOf(repo, shared.file);
  rows.forEach((e, i) => (e.shared = i));
  if (link.length === algo.rawsz) return { rows: merged(rows, own), shared };
  const { gone, replaced } = readLink(repo, link, rows.length);
  let next = 0;
  for (const i of replaced) {
    if (i >= rows.length) throw fatal(`position for replacement ${i} exceeds base index size ${rows.length}`, "INDEX_CORRUPT");
    const e = own[next++];
    if (!e) throw fatal(`too many replacements (${own.length} vs ${own.length})`, "INDEX_CORRUPT");
    if (e.path !== "") throw fatal(`corrupt link extension, entry ${i} should have zero length name`, "INDEX_CORRUPT");
    e.path = rows[i]!.path;
    e.shared = i;
    rows[i] = e;
  }
  const last = gone.last();
  if (last >= rows.length) throw fatal(`position for delete ${last} exceeds base index size ${rows.length}`, "INDEX_CORRUPT");
  const added = own.slice(next);
  const nameless = added.findIndex((e) => e.path === "");
  if (nameless >= 0) throw fatal(`corrupt link extension, entry ${nameless} should have non-zero length name`, "INDEX_CORRUPT");
  return { rows: merged(rows.filter((_, i) => !gone.has(i)), added), shared };
}

function readLink(repo: Repository, b: Uint8Array, size: number): Link {
  const { ctx, algo } = repo;
  const set = (at: number, what: string): { bits: Bits; next: number } => {
    try {
      const { ewah, next } = readEwah(b, at, b.length, size + 64);
      return { bits: unpackBits(ewah), next };
    } catch (e) {
      if (!(e instanceof GitError)) throw e;
      ctx.error(e.message.split("\n")[0]!);
      ctx.error(`corrupt ${what} bitmap in link extension`);
      throw corrupt();
    }
  };
  const gone = set(algo.rawsz, "delete");
  const replaced = set(gone.next, "replace");
  if (replaced.next !== b.length) {
    ctx.error("garbage at the end of link extension");
    throw corrupt();
  }
  return { gone: gone.bits, replaced: replaced.bits };
}

/** Two sorted lists in one. A row of the second goes before an equal one of the first. */
function merged(a: IndexEntry[], b: IndexEntry[]): IndexEntry[] {
  if (!b.length) return a;
  const out: IndexEntry[] = [];
  let i = 0;
  for (const e of b) {
    while (i < a.length && (a[i]!.path < e.path || (a[i]!.path === e.path && a[i]!.stage < e.stage))) out.push(a[i++]!);
    out.push(e);
  }
  while (i < a.length) out.push(a[i++]!);
  return out;
}

/** The shared file lies next to the index, or in the repository. */
function sharedPath(repo: Repository, index: BStr, oid: Oid): BStr {
  const near = index.slice(0, index.lastIndexOf("/") + 1) + PREFIX + oid;
  const own = `${repo.gitDir}/${PREFIX}${oid}`;
  return near === own || exists(repo.ctx.fs, near) || !exists(repo.ctx.fs, own) ? near : own;
}

function readShared(repo: Repository, index: BStr, oid: Oid): Uint8Array {
  const { fs } = repo.ctx;
  const raw = repo.algo.rawsz;
  const path = sharedPath(repo, index, oid);
  const shown = repo.showFile(path);
  let file: Uint8Array;
  try {
    file = fs.readFile(path);
  } catch (e) {
    throw fatal(`${shown}: index file open failed: ${strerror(e)}`, "INDEX_CORRUPT");
  }
  if (file.length < 12 + raw) throw fatal(`${shown}: index file smaller than expected`, "INDEX_CORRUPT");
  const found = checksumOf(file, raw);
  if (found !== oid) throw fatal(`broken index, expect ${oid} in ${shown}, got ${found}`, "INDEX_CORRUPT");
  freshen(repo, path);
  return file;
}

/** Tell that a shared file is in use, so that it is not cleared away. */
function freshen(repo: Repository, path: BStr): boolean {
  const { fs, platform } = repo.ctx;
  const now = platform.now() / 1000;
  try {
    fs.utimes(path, now, now);
    return true;
  } catch {
    return false;
  }
}

/** The rows that go into the index itself, and what its "link" extension says about the shared ones. */
export function splitRows(repo: Repository, rows: readonly IndexEntry[], shared: SharedRows): { own: IndexEntry[]; link: Uint8Array } {
  const base = rowsOf(repo, shared.file);
  const used = new Bits();
  const replaced = new Bits();
  const changes: IndexEntry[] = [];
  const added: IndexEntry[] = [];
  for (const e of rows) {
    const i = e.shared;
    const was = i === undefined ? undefined : base[i];
    if (i === undefined || was?.path !== e.path || was.stage !== e.stage) {
      added.push(e);
      continue;
    }
    used.set(i);
    if (sameRow(was, e)) continue;
    replaced.set(i);
    changes.push({ ...e, path: "" });
  }
  const gone = new Bits();
  for (let i = 0; i < base.length; i++) if (!used.has(i)) gone.set(i);
  const w = new ByteWriter().hex(shared.oid);
  for (const set of [gone, replaced]) {
    const ewah = { ...packBits(set), bits: set.last() + 1 };
    const packed = new Uint8Array(ewahSize(ewah));
    writeEwah(ewah, packed, 0);
    w.bytes(packed);
  }
  return { own: [...changes, ...added], link: w.done() };
}

/** Whether so much has changed that all rows should go into a new shared file. */
export function wantsNewShared(repo: Repository, rows: readonly IndexEntry[]): boolean {
  if (repo.ctx.envBool("GIT_TEST_SPLIT_INDEX", false)) return true;
  let limit = repo.config.int("splitindex.maxpercentchange", 20);
  if (limit < 0 || limit > 100) {
    repo.ctx.error(`splitIndex.maxPercentChange value '${limit}' should be between 0 and 100`);
    limit = 20;
  }
  if (limit === 0) return true;
  if (limit === 100) return false;
  let added = 0;
  for (const e of rows) if (e.shared === undefined) added++;
  return added * 100 > rows.length * limit;
}

/** Put all rows into a new shared file. Null when the repository does not let us. */
export function writeShared(repo: Repository, rows: readonly IndexEntry[], version: number): SharedRows | null {
  const { ctx, algo, gitDir } = repo;
  const w = new ByteWriter(rows.length * 96 + 64);
  encodeRows(w, rows, versionFor(version, rows));
  const oid = ctx.platform.hash(algo.name, w.view());
  const file = w.hex(oid).done();
  const path = `${gitDir}/${PREFIX}${oid}`;
  let temp: TempFile;
  try {
    temp = TempFile.create(ctx, "sharedindex_", file, gitDir, undefined, 0o666);
  } catch {
    return null;
  }
  using _ = temp;
  repo.adjustShared(temp.path, false);
  ctx.fs.rename(temp.path, path);
  clearOld(repo, path);
  return { oid, file };
}

/** Say on writing an index that its shared file is needed for longer. */
export function keepShared(repo: Repository, index: BStr, { oid }: SharedRows): void {
  const path = sharedPath(repo, index, oid);
  if (!freshen(repo, path)) repo.ctx.warning(`could not freshen shared index '${repo.showFile(path)}'`);
}

/** Remove shared files that no index has used for some time. */
function clearOld(repo: Repository, current: BStr): void {
  const { fs, clock } = repo.ctx;
  const setting = repo.config.entry("splitindex.sharedindexexpire");
  if (setting?.value === null) throw missingValue(setting);
  const until = parseExpiry(setting?.value ?? "2.weeks.ago", clock);
  if (until === null) throw badVariable(setting!, `Invalid splitindex.sharedindexexpire: '${setting!.value}'`);
  if (until === 0) return;
  for (const { name } of readDirOrEmpty(fs, repo.gitDir)) {
    const path = `${repo.gitDir}/${name}`;
    if (!name.startsWith(PREFIX) || path === current) continue;
    const st = fs.stat(path);
    if (!st || st.mtimeSec > until) continue;
    try {
      removeFile(fs, path);
    } catch (e) {
      if (!isErrno(e, "ENOENT")) repo.ctx.warning(`unable to unlink '${repo.showFile(path)}': ${strerror(e)}`);
    }
  }
}
