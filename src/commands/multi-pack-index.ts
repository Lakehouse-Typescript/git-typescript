import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import { openMidx, type MultiPackIndex } from "../objects/midx.js";
import { expireMidxPacks, repackMidx, verifyMidx, type MidxPlace } from "../packs/midx-maintain.js";
import { writeMidx, type MidxResult } from "../packs/midx-write.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";

const WRITE = `git multi-pack-index [<options>] write [--preferred-pack=<pack>]
  [--[no-]bitmap] [--[no-]incremental] [--[no-]stdin-packs]
  [--refs-snapshot=<path>] [--[no-]write-chain-file]
  [--base=<checksum>]`;
const COMPACT = `git multi-pack-index [<options>] compact [--[no-]incremental]
  [--[no-]bitmap] [--base=<checksum>] [--[no-]write-chain-file]
  <from> <to>`;
const VERIFY = "git multi-pack-index [<options>] verify";
const EXPIRE = "git multi-pack-index [<options>] expire";
const REPACK = "git multi-pack-index [<options>] repack [--batch-size=<size>]";

/** Options that work before and after the name of the sub-command. */
interface Shared {
  objectDir: BStr | null;
  progress: boolean;
}

export async function multiPackIndex(c: Invocation): Promise<number> {
  const repo = c.repo;
  // Packs and bitmaps are about what is stored, not about what stands in for it.
  repo.odb.replacements = null;
  const shared: Shared = { objectDir: null, progress: c.ctx.stderr.isTTY };
  const subs: Record<string, (repo: Repository, args: BStr[], s: Shared) => number | Promise<number>> = { write, compact, verify, expire, repack };
  let run: (typeof subs)[string] = write;
  const o = options(repo, [WRITE, COMPACT, VERIFY, EXPIRE, REPACK], shared);
  for (const [name, f] of Object.entries(subs)) o.sub(name, () => (run = f));
  const rest = o.parse(c.args);
  return run(repo, rest, shared);
}

function options(repo: Repository, usage: string[], s: Shared): Options {
  const o = new Options(repo.ctx, usage);
  o.str("object-dir", "directory", "object directory containing set of packfile and pack-index pairs", (v) => (s.objectDir = v));
  o.bool("progress", "force progress reporting", (v) => (s.progress = v));
  return o;
}

/** The object directory asked for; it has to be one this repository reads from. */
function placeOf(repo: Repository, s: Shared): MidxPlace {
  const { ctx, odb } = repo;
  const { progress } = s;
  const mine = { objectDir: repo.objectDir, progress };
  if (s.objectDir === null) return mine;
  const real = (dir: BStr): BStr => {
    try {
      return ctx.fs.realpath(dir);
    } catch {
      return dir;
    }
  };
  const want = real(ctx.abs(s.objectDir));
  if (real(repo.objectDir) === want) return mine;
  const hit = odb.directories().find((dir) => real(dir) === want);
  if (hit === undefined) throw fatal(`object directory is not an alternate of the current repository: '${want}'`, "NOT_FOUND");
  return { objectDir: hit, progress };
}

interface LayerOptions {
  bitmap: boolean;
  incremental: boolean;
  keepChain: boolean;
  /** Checksum of the layer to build on, or "none". */
  onTop: BStr | null;
}

function layerOptions(o: Options, l: LayerOptions, order: "write" | "compact"): void {
  const bitmap = (): Options => o.bool("bitmap", "write multi-pack bitmap", (v) => (l.bitmap = v));
  if (order === "write") bitmap();
  o.str("base", "checksum", "base MIDX for incremental writes", (v) => (l.onTop = v));
  if (order === "compact") bitmap();
  o.bool("incremental", "write a new incremental MIDX", (v) => (l.incremental = v));
  o.bool("write-chain-file", "write the multi-pack-index chain file", (v) => (l.keepChain = !v));
}

function checkLayer(o: Options, l: LayerOptions, order: "write" | "compact"): void {
  if (l.keepChain && !l.incremental) throw o.usageError("cannot use --no-write-chain-file without --incremental");
  if (order === "write" && l.onTop !== null && !l.keepChain) throw o.usageError("cannot use --base without --no-write-chain-file");
}

const baseOf = (l: LayerOptions): { base?: BStr | null } => (!l.onTop ? {} : { base: l.onTop === "none" ? null : l.onTop });

function finish(repo: Repository, l: LayerOptions, r: MidxResult): number {
  if (l.keepChain && r.checksum) repo.ctx.out(r.checksum + "\n");
  return r.status < 0 ? 255 : r.status;
}

function write(repo: Repository, args: BStr[], s: Shared): number {
  const l: LayerOptions = { bitmap: false, incremental: false, keepChain: false, onTop: null };
  let preferred: BStr | null = null;
  let stdinPacks = false;
  let snapshot: BStr | null = null;
  const o = options(repo, [WRITE], s);
  o.str("preferred-pack", "preferred-pack", "pack for reuse when computing a multi-pack bitmap", (v) => (preferred = v));
  layerOptions(o, l, "write");
  o.bool("stdin-packs", "write multi-pack index containing only given indexes", (v) => (stdinPacks = v));
  o.str("refs-snapshot", "file", "refs snapshot for selecting bitmap commits", (v) => (snapshot = v));
  if (o.parse(args).length) throw o.usageError();
  checkLayer(o, l, "write");
  const at = placeOf(repo, s);
  void repo.odb.midx;
  return finish(repo, l, writeMidx(repo, { ...at, ...l, ...baseOf(l), preferred, refsSnapshot: snapshot, ...(stdinPacks ? { only: [...repo.ctx.stdin.records()] } : {}) }));
}

function compact(repo: Repository, args: BStr[], s: Shared): number {
  const l: LayerOptions = { bitmap: false, incremental: false, keepChain: false, onTop: null };
  const o = options(repo, [COMPACT], s);
  layerOptions(o, l, "compact");
  const ends = o.parse(args);
  if (ends.length !== 2) throw o.usageError();
  checkLayer(o, l, "compact");
  const at = placeOf(repo, s);
  const layers = openMidx(repo.odb, `${at.objectDir}/pack`)?.layers() ?? [];
  const find = (checksum: BStr): MultiPackIndex => {
    const hit = layers.find((m) => m.checksum === checksum);
    if (!hit) throw fatal(`could not find MIDX: ${checksum}`, "NOT_FOUND");
    return hit;
  };
  const [from, to] = [find(ends[0]!), find(ends[1]!)];
  if (from === to) throw fatal("MIDX compaction endpoints must be unique", "INVALID_ARGUMENT");
  if (layers.indexOf(from) > layers.indexOf(to)) throw fatal(`MIDX ${ends[0]!} must be an ancestor of ${ends[1]!}`, "INVALID_ARGUMENT");
  return finish(repo, l, writeMidx(repo, { ...at, ...l, ...baseOf(l), compact: { from, to } }));
}

/** For the sub-commands that take no arguments. */
function plain(repo: Repository, usage: string, args: BStr[], s: Shared): MidxPlace {
  const o = options(repo, [usage], s);
  if (o.parse(args).length) throw o.usageError();
  return placeOf(repo, s);
}
const verify = (repo: Repository, args: BStr[], s: Shared): number => verifyMidx(repo, plain(repo, VERIFY, args, s));
const expire = (repo: Repository, args: BStr[], s: Shared): number => expireMidxPacks(repo, plain(repo, EXPIRE, args, s));

function repack(repo: Repository, args: BStr[], s: Shared): Promise<number> {
  let batch = 0;
  const o = options(repo, [REPACK], s);
  o.int("batch-size", "n", "during repack, collect pack-files of smaller size into a batch that is larger than this size", (v) => (batch = v), { noNeg: true, unsigned: true });
  if (o.parse(args).length) throw o.usageError();
  return repackMidx(repo, placeOf(repo, s), batch);
}
