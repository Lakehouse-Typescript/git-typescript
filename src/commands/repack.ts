import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import type { Oid } from "../objects/hash.js";
import { droppable } from "../packs/drop.js";
import { refusePrecious } from "../packs/prune.js";
import { Repacker, type RepackOptions, type Tuning } from "../packs/repack.js";
import type { Repository } from "../repository.js";
import { combineFilters, parseFilter, type FilterSpec } from "../revision/filter.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";

const USAGE = `git repack [-a] [-A] [-d] [-f] [-F] [-l] [-n] [-q] [-b] [-m]
[--window=<n>] [--depth=<n>] [--threads=<n>] [--keep-pack=<pack-name>]
[--write-midx[=<mode>]] [--name-hash-version=<n>] [--path-walk]
[--filter=<filter-spec>] [--drop-filtered [--dry-run]]`;

/** What the command line and the configuration say. */
class Settings {
  all = false;
  loosen = false;
  cruft = false;
  keepUnreachable = false;
  looseSince: BStr | null = null;
  remove = false;
  quiet = false;
  local = false;
  tuning = noTuning();
  cruftSize = 0;
  cruftExpiration: BStr | null = null;
  combineBelow = 0;
  expireTo: BStr | null = null;
  reuseDeltas = true;
  reuseObjects = true;
  islands: boolean;
  pathWalk = false;
  nameHash = 0;
  keep: BStr[] = [];
  packKept: boolean | null;
  bitmap: boolean | null;
  explicitBitmap = false;
  filter: FilterSpec | null = null;
  filterTo: BStr | null = null;
  dropFiltered = false;
  dryRun = false;
  geometric = 0;
  midx: RepackOptions["midx"] = null;
  serverInfo: boolean;
  offsetDeltas: boolean;
  midxHasCruft: boolean;
  midxFactor: number;
  layerThreshold: number;
  cruftTuning: Tuning;

  constructor(repo: Repository) {
    const { config } = repo;
    const text = (key: string): BStr | null => config.get(key) ?? null;
    this.offsetDeltas = config.bool("repack.usedeltabaseoffset", true);
    this.packKept = config.bool("repack.packkeptobjects") ?? null;
    this.bitmap = config.bool("repack.writebitmaps") ?? config.bool("pack.writebitmaps") ?? null;
    this.islands = config.bool("repack.usedeltaislands", false);
    this.serverInfo = config.bool("repack.updateserverinfo", true);
    this.midxHasCruft = config.bool("repack.midxmustcontaincruft", true);
    this.midxFactor = config.int("repack.midxsplitfactor") ?? 2;
    this.layerThreshold = config.int("repack.midxnewlayerthreshold") ?? 8;
    this.cruftTuning = { window: text("repack.cruftwindow"), windowMemory: text("repack.cruftwindowmemory"), depth: text("repack.cruftdepth"), threads: text("repack.cruftthreads"), maxSize: 0 };
  }
}

const noTuning = (): Tuning => ({ window: null, windowMemory: null, depth: null, threads: null, maxSize: 0 });

export async function repack(c: Invocation): Promise<number> {
  const { repo, ctx } = c;
  const s = new Settings(repo);
  options(c, s).parse(c.args);
  const dropped = checkDropping(repo, s);
  if (s.dryRun) {
    for (const oid of dropped!) ctx.out(oid + "\n");
    return 0;
  }
  if (dropped) {
    s.remove = true;
    if (!s.explicitBitmap) s.bitmap = false;
  }
  if (s.remove) refusePrecious(repo, "delete packs");
  exclusive([s.loosen, "-A"], [s.keepUnreachable, "-k/--keep-unreachable"], [s.cruft, "--cruft"]);
  const everything = s.all || s.loosen || s.cruft;
  exclusive([s.geometric !== 0, "--geometric"], [everything, "-A/-a"]);
  if (s.bitmap && !everything && !s.midx) {
    throw fatal("Incremental repacks are incompatible with bitmap indexes.  Use\n--no-write-bitmap-index or disable the pack.writeBitmaps configuration.");
  }
  if (s.filterTo !== null && !s.filter) throw fatal("option '--filter-to' can only be used along with '--filter'");
  if (s.midxFactor < 2) throw fatal(`invalid value for --midx-split-factor: ${s.midxFactor}`);
  if (s.layerThreshold < 1) throw fatal(`invalid value for --midx-new-layer-threshold: ${s.layerThreshold}`);
  const { tuning, cruftTuning: own } = s;
  await new Repacker(repo, {
    ...s,
    everything,
    dropped,
    unreachable: s.cruft ? "cruft" : s.loosen ? "loosen" : s.keepUnreachable ? "keep" : "drop",
    cruft: {
      tuning: {
        window: own.window ?? tuning.window,
        windowMemory: own.windowMemory ?? tuning.windowMemory,
        depth: own.depth ?? tuning.depth,
        threads: own.threads ?? tuning.threads,
        maxSize: s.cruftSize || tuning.maxSize,
      },
      expiration: s.cruftExpiration,
      combineBelow: s.combineBelow,
      expireTo: s.expireTo,
    },
  }).run();
  return 0;
}

/** The objects to forget with --drop-filtered. */
function checkDropping(repo: Repository, s: Settings): Set<Oid> | null {
  if (!s.dropFiltered) {
    if (s.dryRun) throw fatal("--dry-run only takes effect with --drop-filtered");
    return null;
  }
  if (s.filterTo !== null) throw fatal("options '--drop-filtered' and '--filter-to' cannot be used together");
  if (!s.filter) throw fatal("--drop-filtered requires --filter");
  if (!s.all && !s.loosen) throw fatal("--drop-filtered requires -a");
  if (s.filter.kind !== "blob:limit") throw fatal("--drop-filtered only supports --filter=blob:limit=<n> for now");
  if (s.explicitBitmap && s.bitmap) throw fatal("options '--drop-filtered' and '--write-bitmap-index' cannot be used together");
  return droppable(repo, s.filter.limit);
}

function exclusive(...options: [boolean, string][]): void {
  const used = options.filter(([on]) => on).map(([, name]) => `'${name}'`);
  if (used.length === 2) throw fatal(`options ${used[0]} and ${used[1]} cannot be used together`);
  if (used.length > 2) throw fatal(`options ${used.slice(0, -1).join(", ")}, and ${used.at(-1)} cannot be used together`);
}

function options(c: Invocation, s: Settings): Options {
  const { ctx } = c;
  const o = new Options(ctx, [USAGE]);
  const size = { unsigned: true, noNeg: true };
  return o
    .flag("a", "pack everything in a single pack", () => (s.all = true))
    .flag("A", "same as -a, and turn unreachable objects loose", () => (s.loosen = true))
    .bool("cruft", "same as -a, pack unreachable cruft objects separately", (v) => (s.cruft = v))
    .str("cruft-expiration", "approxidate", "with --cruft, expire objects older than this", (v) => (s.cruftExpiration = v))
    .int("combine-cruft-below-size", "n", "with --cruft, only repack cruft packs smaller than this", (v) => (s.combineBelow = v), size)
    .int("max-cruft-size", "n", "with --cruft, limit the size of new cruft packs", (v) => (s.cruftSize = v), size)
    .flag("d", "remove redundant packs, and run git-prune-packed", () => (s.remove = true))
    .flag("f", "pass --no-reuse-delta to git-pack-objects", () => (s.reuseDeltas = false))
    .flag("F", "pass --no-reuse-object to git-pack-objects", () => (s.reuseObjects = false))
    .int("name-hash-version", "n", "specify the name hash version to use for grouping similar objects by path", (v) => (s.nameHash = v))
    .bool("path-walk", "pass --path-walk to git-pack-objects", (v) => (s.pathWalk = v))
    .flag("n", "do not run git-update-server-info", () => (s.serverInfo = false))
    .bool("q,quiet", "be quiet", (v) => (s.quiet = v))
    .bool("l,local", "pass --local to git-pack-objects", (v) => (s.local = v))
    .bool("b,write-bitmap-index", "write bitmap index", (v) => {
      s.bitmap = v;
      s.explicitBitmap = true;
    })
    .bool("i,delta-islands", "pass --delta-islands to git-pack-objects", (v) => (s.islands = v))
    .str("unpack-unreachable", "approxidate", "with -A, do not loosen objects older than this", (v) => {
      s.looseSince = v;
      s.loosen ||= v !== null;
    })
    .bool("k,keep-unreachable", "with -a, repack unreachable objects", (v) => (s.keepUnreachable = v))
    .str("window", "n", "size of the window used for delta compression", (v) => (s.tuning.window = v))
    .str("window-memory", "bytes", "same as the above, but limit memory size instead of entries count", (v) => (s.tuning.windowMemory = v))
    .str("depth", "n", "limits the maximum delta depth", (v) => (s.tuning.depth = v))
    .str("threads", "n", "limits the maximum number of threads", (v) => (s.tuning.threads = v))
    .int("max-pack-size", "n", "maximum size of each packfile", (v) => (s.tuning.maxSize = v), size)
    .str("filter", "args", "object filtering", (v) => (s.filter = v === null ? null : combineFilters(ctx, s.filter, parseFilter(v))))
    .bool("pack-kept-objects", "repack objects in packs marked with .keep", (v) => (s.packKept = v))
    .str("keep-pack", "name", "do not repack this pack", (v) => (s.keep = v === null ? [] : [...s.keep, v]))
    .int("g,geometric", "n", "find a geometric progression with factor <N>", (v) => (s.geometric = v))
    .opt("write-midx", "mode", "write a multi-pack index of the resulting packs", (v, off) => {
      if (v !== null && v !== "incremental") throw o.fail(`unknown value for write-midx: ${v}`);
      s.midx = off ? null : v === null ? "flat" : "layers";
    })
    .flag("m", "write a multi-pack index of the resulting packs", () => (s.midx = "flat"), { hidden: true })
    .str("expire-to", "dir", "pack prefix to store a pack containing pruned objects", (v) => (s.expireTo = v))
    .str("filter-to", "dir", "pack prefix to store a pack containing filtered out objects", (v) => (s.filterTo = v))
    .bool("drop-filtered", "delete filtered out objects (requires --filter)", (v) => (s.dropFiltered = v))
    .bool("dry-run", "only show which objects would be dropped", (v) => (s.dryRun = v));
}
