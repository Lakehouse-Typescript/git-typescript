import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import { buildBitmaps } from "../bitmap/build.js";
import { openBitmaps } from "../bitmap/open.js";
import { NotClosed } from "../bitmap/reach.js";
import { ListSource, type PackSpan } from "../bitmap/source.js";
import { BitmapWalk, canFilter } from "../bitmap/walk.js";
import { isOid, type ObjectType, type Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { combineFilters, parseFilter, type FilterSpec } from "../revision/filter.js";
import { listObjects, unwrapTags, type NamedObject } from "../revision/objects.js";
import { canWalkPaths, filterPaths, PathWalk, type PathWalkOptions } from "../revision/path-walk.js";
import { expandRevision } from "../revision/ranges.js";
import { RevisionQuery } from "../revision/rev-list.js";
import { OBJ_COMMIT, packTypeName, type Pack } from "../objects/pack.js";
import { Chooser } from "../packs/choose.js";
import { addCruft, addFromPacks, readPackNames } from "../packs/collect.js";
import { Elsewhere } from "../packs/elsewhere.js";
import { DEFAULT_INDEX, installFile, type IndexStyle } from "../packs/index-file.js";
import { Islands } from "../packs/islands.js";
import { nameHash, pathHash } from "../packs/name-hash.js";
import { writePackFiles } from "../packs/output.js";
import { Outsiders } from "../packs/outsiders.js";
import { PackItem, PackPlan } from "../packs/plan.js";
import { indexRoots, reflogRoots, refRoots } from "../packs/roots.js";
import { promisedObjects } from "../objects/promised.js";
import { anyOld, objectTimes, packTimes, recentObjects } from "../packs/stray.js";
import { VerbatimCopy } from "../packs/verbatim.js";
import { PackOutput, PackWriter, writingOrder } from "../packs/write.js";
import type { BStr } from "../util/bytes.js";
import { approxidate, clockFor } from "../util/date.js";
import { fatal } from "../util/errors.js";
import { Attributes } from "../worktree/attributes.js";
import { Progress } from "../util/progress.js";
import type { Steps } from "../util/steps.js";
import { topoSort } from "../revision/graph.js";

const USAGE = [
  `git pack-objects [-q | --progress | --all-progress] [--all-progress-implied]
                 [--no-reuse-delta] [--delta-base-offset] [--non-empty]
                 [--local] [--incremental] [--window=<n>] [--depth=<n>]
                 [--revs [--unpacked | --all]] [--keep-pack=<pack-name>]
                 [--cruft] [--cruft-expiration=<time>]
                 [--stdout [--filter=<filter-spec>] | <base-name>]
                 [--shallow] [--keep-true-parents] [--[no-]sparse]
                 [--name-hash-version=<n>] [--path-walk] < <object-list>`,
];

const MAX_DEPTH = 4095;
const MIN_PACK_SIZE = 1 << 20;

interface Settings {
  progress: 0 | 1 | 2;
  allProgressImplied: boolean;
  index: IndexStyle;
  maxPackSize: number;
  local: boolean;
  incremental: boolean;
  window: number;
  windowMemory: number;
  depth: number;
  reuseDelta: boolean;
  reuseObject: boolean;
  ofsDelta: boolean;
  threads: number;
  nonEmpty: boolean;
  revs: boolean;
  unpacked: boolean;
  all: boolean;
  reflog: boolean;
  indexed: boolean;
  stdinPacks: null | "plain" | "follow";
  stdout: boolean;
  includeTag: boolean;
  keepUnreachable: boolean;
  packLoose: boolean;
  unpackUnreachable: boolean;
  /** Older unreachable objects are dropped instead of being turned loose. */
  unpackCutoff: number;
  cruft: boolean;
  cruftCutoff: number | null;
  thin: boolean;
  pathWalk: boolean;
  shallow: boolean;
  sparse: boolean;
  honorKeep: boolean;
  keepPacks: Set<BStr>;
  level: number;
  useBitmap: boolean | null;
  writeBitmap: boolean | "quiet";
  filter: FilterSpec | null;
  missing: "error" | "allow-any" | "allow-promisor";
  excludePromisor: boolean;
  bestEffortPromisor: boolean;
  islands: boolean;
  uriProtocols: BStr[];
  hashVersion: number;
}

function readConfig(repo: Repository): Settings {
  const { config } = repo;
  const level = config.int("pack.compression") ?? config.int("core.compression") ?? -1;
  if (level < -1 || level > 9) throw fatal(`bad pack compression level ${level}`);
  const version = config.int("pack.indexversion", 2);
  if (version > 2 || version < 0) throw fatal(`bad pack.indexVersion=${version >>> 0}`);
  return {
    progress: repo.ctx.stderr.isTTY ? 1 : 0,
    allProgressImplied: false,
    index: { ...DEFAULT_INDEX, version: version === 1 ? 1 : 2 },
    maxPackSize: config.int("pack.packsizelimit", 0),
    local: false,
    incremental: false,
    window: config.int("pack.window", 10),
    windowMemory: config.int("pack.windowmemory", 0),
    depth: config.int("pack.depth", 50),
    reuseDelta: true,
    reuseObject: true,
    ofsDelta: false,
    threads: config.int("pack.threads", 0),
    nonEmpty: false,
    revs: false,
    unpacked: false,
    all: false,
    reflog: false,
    indexed: false,
    stdinPacks: null,
    stdout: false,
    includeTag: false,
    keepUnreachable: false,
    packLoose: false,
    unpackUnreachable: false,
    unpackCutoff: 0,
    cruft: false,
    cruftCutoff: null,
    thin: false,
    pathWalk: config.bool("pack.usepathwalk", false),
    shallow: false,
    sparse: repo.ctx.envBool("GIT_TEST_PACK_SPARSE", config.bool("pack.usesparse", true)),
    honorKeep: false,
    keepPacks: new Set(),
    level,
    useBitmap: null,
    writeBitmap: false,
    filter: null,
    missing: "error",
    excludePromisor: false,
    bestEffortPromisor: false,
    islands: false,
    uriProtocols: [],
    hashVersion: -1,
  };
}

export async function packObjects(c: Invocation): Promise<number> {
  const { ctx, repo } = c;
  // A pack holds what is stored, not what stands in for it.
  repo.seeStored();
  const s = readConfig(repo);
  const clock = clockFor(ctx.platform, ctx.env);
  const o = new Options(ctx, USAGE);
  const when = (v: BStr): number => (v === "never" ? 0 : approxidate(v, clock).time);
  o.bool("q,quiet", "do not show progress meter", (v) => (s.progress = v ? 0 : 1))
    .bool("progress", "show progress meter", (v) => (s.progress = v ? 1 : 0))
    .bool("all-progress", "show progress meter during object writing phase", (v) => (s.progress = v ? 2 : 0))
    .bool("all-progress-implied", "similar to --all-progress when progress meter is shown", (v) => (s.allProgressImplied = v))
    .str("index-version", "version>[,<offset>]", "write the pack index file in the specified idx format version", (v) => (s.index = indexStyle(v!)), { noNeg: true, hint: "<version>[,<offset>]" })
    .int("max-pack-size", "n", "maximum size of each output pack file", (v) => (s.maxPackSize = v), { noNeg: true, unsigned: true })
    .bool("local", "ignore borrowed objects from alternate object store", (v) => (s.local = v))
    .bool("incremental", "ignore packed objects", (v) => (s.incremental = v))
    .int("window", "n", "limit pack window by objects", (v) => (s.window = v))
    .int("window-memory", "n", "limit pack window by memory in addition to object limit", (v) => (s.windowMemory = v), { noNeg: true, unsigned: true })
    .int("depth", "n", "maximum length of delta chain allowed in the resulting pack", (v) => (s.depth = v))
    .bool("reuse-delta", "reuse existing deltas", (v) => (s.reuseDelta = v))
    .bool("reuse-object", "reuse existing objects", (v) => (s.reuseObject = v))
    .bool("delta-base-offset", "use OFS_DELTA objects", (v) => (s.ofsDelta = v))
    .int("threads", "n", "use threads when searching for best delta matches", (v) => (s.threads = v))
    .bool("non-empty", "do not create an empty pack output", (v) => (s.nonEmpty = v))
    .bool("revs", "read revision arguments from standard input", (v) => (s.revs = v))
    .flag("unpacked", "limit the objects to those that are not yet packed", () => (s.unpacked = true))
    .flag("all", "include objects reachable from any reference", () => (s.all = true))
    .flag("reflog", "include objects referred by reflog entries", () => (s.reflog = true))
    .flag("indexed-objects", "include objects referred to by the index", () => (s.indexed = true))
    .opt("stdin-packs", "mode", "read packs from stdin", (v, off) => {
      if (off) s.stdinPacks = null;
      else if (v === null || v === "") s.stdinPacks = "plain";
      else if (v === "follow") s.stdinPacks = "follow";
      else throw fatal(`invalid value for 'stdin-packs': '${v}'`);
    })
    .bool("stdout", "output pack to stdout", (v) => (s.stdout = v))
    .bool("include-tag", "include tag objects that refer to objects to be packed", (v) => (s.includeTag = v))
    .bool("keep-unreachable", "keep unreachable objects", (v) => (s.keepUnreachable = v))
    .bool("pack-loose-unreachable", "pack loose unreachable objects", (v) => (s.packLoose = v))
    .opt("unpack-unreachable", "time", "unpack unreachable objects newer than <time>", (v, off) => {
      s.unpackUnreachable = !off;
      s.unpackCutoff = off || v === null ? 0 : when(v);
    })
    .bool("cruft", "create a cruft pack", (v) => (s.cruft = v))
    .opt("cruft-expiration", "time", "expire cruft objects older than <time>", (v, off) => {
      s.cruftCutoff = off || v === null ? null : when(v);
      if (!off) s.cruft = true;
    })
    .bool("sparse", "use the sparse reachability algorithm", (v) => (s.sparse = v))
    .bool("thin", "create thin packs", (v) => (s.thin = v))
    .bool("path-walk", "use the path-walk API to walk objects when possible", (v) => (s.pathWalk = v))
    .bool("shallow", "create packs suitable for shallow fetches", (v) => (s.shallow = v))
    .bool("honor-pack-keep", "ignore packs that have companion .keep file", (v) => (s.honorKeep = v))
    .str("keep-pack", "name", "ignore this pack", (v) => (v === null ? s.keepPacks.clear() : s.keepPacks.add(v)))
    .int("compression", "n", "pack compression level", (v) => (s.level = v))
    .bool("keep-true-parents", "do not hide commits by grafts", (v) => {
      if (v) repo.addTrueParents();
    })
    .bool("use-bitmap-index", "use a bitmap index if available to speed up counting objects", (v) => (s.useBitmap = v))
    .bool("write-bitmap-index", "write a bitmap index together with the pack index", (v) => (s.writeBitmap = v))
    .bool("write-bitmap-index-quiet", "write a bitmap index if possible", (v) => (s.writeBitmap = v ? "quiet" : false), { hidden: true })
    .str("filter", "args", "object filtering", (v) => {
      s.filter = v === null ? null : combineFilters(ctx, s.filter, parseFilter(v));
    })
    .str("missing", "action", "handling for missing objects", (v) => {
      if (v !== "error" && v !== "allow-any" && v !== "allow-promisor") throw fatal(`invalid value for '--missing': '${v}'`);
      s.missing = v;
    }, { noNeg: true })
    .bool("exclude-promisor-objects", "do not pack objects in promisor packfiles", (v) => (s.excludePromisor = v))
    .bool("exclude-promisor-objects-best-effort", "implies --missing=allow-any", (v) => (s.bestEffortPromisor = v))
    .bool("delta-islands", "respect islands during delta compression", (v) => (s.islands = v))
    .str("uri-protocol", "protocol", "exclude any configured uploadpack.blobpackfileuri with this protocol", (v) => {
      if (v === null) s.uriProtocols = [];
      else s.uriProtocols.push(v);
    })
    .int("name-hash-version", "n", "use the specified name-hash function to group similar objects", (v) => (s.hashVersion = v));
  const rest = o.parse(c.args);
  if (rest.length > 1 || (rest.length === 0) !== s.stdout) throw o.usageError();
  const base = rest[0] ?? null;

  if (s.depth < 0) s.depth = 0;
  if (s.depth > MAX_DEPTH) {
    ctx.warning(`delta chain depth ${s.depth} is too deep, forcing ${MAX_DEPTH}`);
    s.depth = MAX_DEPTH;
  }
  if (s.level < -1 || s.level > 9) throw fatal(`bad pack compression level ${s.level}`);
  if (s.excludePromisor && s.bestEffortPromisor) throw fatal("options '--exclude-promisor-objects' and '--exclude-promisor-objects-best-effort' cannot be used together");
  if (s.hashVersion === -1) s.hashVersion = envNumber(ctx.env["GIT_TEST_NAME_HASH_VERSION"]) ?? 1;
  if (s.hashVersion !== 1 && s.hashVersion !== 2) throw fatal(`invalid --name-hash-version option: ${s.hashVersion}`);
  if (s.writeBitmap && !s.stdout && s.hashVersion !== 1) {
    ctx.warning("currently, --write-bitmap-index requires --name-hash-version=1");
    s.hashVersion = 1;
  }
  const internalRevs = s.thin || s.all || s.reflog || s.indexed || s.excludePromisor || s.bestEffortPromisor || s.keepUnreachable || s.unpackUnreachable || s.packLoose || s.unpacked;
  if (s.stdout || !(s.revs || internalRevs)) s.writeBitmap = false;
  if (s.stdinPacks && s.filter) throw fatal("options '--stdin-packs' and '--filter' cannot be used together");
  if (s.keepUnreachable && s.unpackUnreachable) throw fatal("options '--keep-unreachable' and '--unpack-unreachable' cannot be used together");
  if (s.stdinPacks && s.cruft) throw fatal("options '--stdin-packs' and '--cruft' cannot be used together");
  if (s.stdinPacks && (s.revs || s.thin || s.all || s.reflog || s.indexed)) throw fatal("cannot use internal rev list with --stdin-packs");
  if (s.cruft && (s.revs || internalRevs)) throw fatal("cannot use internal rev list with --cruft");
  if (!s.stdinPacks && !s.cruft) s.revs = s.revs || internalRevs;
  if (s.stdout) {
    if (s.maxPackSize > 0 && c.args.some((a) => a.startsWith("--max-pack-size"))) throw fatal("--max-pack-size cannot be used to build a pack for transfer");
    s.maxPackSize = 0;
  } else if (s.thin) throw fatal("--thin cannot be used to build an indexable pack");
  if (s.maxPackSize > 0 && s.maxPackSize < MIN_PACK_SIZE) {
    ctx.warning("minimum pack size limit is 1 MiB");
    s.maxPackSize = MIN_PACK_SIZE;
  }
  if (s.allProgressImplied && s.progress > 0) s.progress = 2;
  if (s.pathWalk && s.filter && !canWalkPaths(ctx, s.filter)) {
    ctx.warning("cannot use --filter with --path-walk");
    s.pathWalk = false;
  }
  return new PackCommand(repo, s, base).run();
}

const envNumber = (v: BStr | undefined): number | null => (v !== undefined && /^\d+$/.test(v) ? Number(v) : null);

function indexStyle(v: BStr): IndexStyle {
  const m = /^(\d+)(.*)$/.exec(v);
  if (!m) throw fatal(`bad index version '${v}'`);
  const version = Number(m[1]);
  if (version > 2) throw fatal(`unsupported index version ${version}`);
  let bigFrom = DEFAULT_INDEX.bigFrom;
  if (m[2] !== "") {
    const off = /^,(0[xX][0-9a-fA-F]+|\d+)$/.exec(m[2]!);
    if (!off || Number(off[1]) >= 0x80000000) throw fatal(`bad index version '${v}'`);
    bigFrom = Number(off[1]);
  }
  return { version: version === 1 ? 1 : 2, bigFrom };
}

interface Start extends NamedObject {
  /** Where the object was found, unless only a revision or a ref led to it. */
  path?: BStr;
}

class PackCommand {
  private readonly plan: PackPlan;
  private readonly chooser: Chooser;
  private readonly islands: Islands | null;
  private readonly elsewhere: Elsewhere;
  private known: Outsiders | null = null;
  private verbatim: VerbatimCopy | null = null;
  private counting: Progress | null = null;
  private counted = 0;
  private bar: Progress | null = null;

  constructor(
    private readonly repo: Repository,
    private readonly s: Settings,
    private readonly base: BStr | null,
  ) {
    const { config, ctx } = repo;
    if (base !== null) repo.odb.checkEntries = true;
    this.elsewhere = new Elsewhere(repo, s.uriProtocols);
    this.chooser = new Chooser(repo, { local: s.local, incremental: s.incremental, honorKeep: s.honorKeep, keep: s.keepPacks });
    this.islands = s.islands && s.revs ? new Islands(repo) : null;
    if (this.islands && s.progress) ctx.err(`Marked ${this.islands.count} island${this.islands.count === 1 ? "" : "s"}, done.\n`);
    const { islands } = this;
    const attributes = new Attributes(repo);
    this.plan = new PackPlan(repo, {
      window: s.window,
      depth: s.depth,
      windowMemory: s.windowMemory,
      reuseDelta: s.reuseDelta,
      reuseObject: s.reuseObject,
      bigFile: config.int("core.bigfilethreshold", 512 << 20),
      hash: s.hashVersion === 2 ? pathHash : nameHash,
      ...(islands ? { allowBase: (it, b) => islands.allows(it.oid, b.oid), rank: (it) => islands.weight(it.oid) } : {}),
      byPath: s.pathWalk && s.revs,
      given: (oid) => this.given?.(oid) ?? null,
      noDelta: (path) => attributes.get(path, "delta") === false,
      onExamine: (done, total) => this.step("Counting objects", done, total),
      onProgress: (done, total) => {
        // A single object has nothing to be compared with.
        if (total > 1) this.step("Compressing objects", done, total);
      },
      onPathProgress: (done, total) => this.step("Compressing objects by path", done, total),
    });
  }

  private step(title: string, done: number, total: number): void {
    const { ctx } = this.repo;
    if (!this.s.progress && !ctx.onProgress) return;
    if (this.bar?.title !== title) {
      this.bar?.stop();
      if (title === "Compressing objects" && this.threads() > 1 && this.s.progress > (this.s.stdout ? 1 : 0)) this.repo.ctx.err(`Delta compression using up to ${this.threads()} threads\n`);
      this.bar = new Progress(ctx, title, total, 0, this.s.progress > 0);
    }
    this.bar.update(done);
    if (done === total) this.bar.stop();
  }
  private threads(): number {
    return this.s.threads > 0 ? this.s.threads : this.repo.ctx.platform.cpus();
  }

  private count(n = 1): void {
    this.counted += n;
    (this.counting ??= Progress.open(this.repo.ctx, this.s.progress > 0, "Enumerating objects", 0))?.update(this.counted);
  }

  private add(oid: Oid, type: Parameters<PackPlan["add"]>[1], path: BStr): void {
    if (this.known && type !== "commit") this.count(this.known.near(path));
    if (this.elsewhere.takes(oid)) return;
    if (!this.chooser.wants(oid)) this.noBitmap("as some objects are not being packed");
    else if (this.plan.add(oid, type, path)) this.count();
  }

  private noBitmap(why: string): void {
    if (this.s.writeBitmap === true) this.repo.ctx.warning(`disabling bitmap writing, ${why}`);
    this.s.writeBitmap = false;
  }

  async run(): Promise<number> {
    const { repo, s, plan } = this;
    const { ctx } = repo;
    ctx.trace.enter("pack-objects", "enumerate-objects");
    let mtimes: Map<Oid, number> | null = null;
    if (s.stdinPacks) this.fromPacks();
    else if (s.cruft) mtimes = this.cruft();
    else if (s.revs) await ctx.inSteps(this.fromRevisions());
    else this.fromList();
    if (s.includeTag) this.addTags();
    this.counting?.stop();
    ctx.trace.leave("pack-objects", "enumerate-objects");
    if (s.nonEmpty && plan.items.length === 0 && !this.verbatim) return 0;
    if (plan.items.length > 0) {
      ctx.trace.enter("pack-objects", "prepare-pack");
      await ctx.inSteps(plan.examine());
      await ctx.inSteps(plan.compress());
      ctx.trace.leave("pack-objects", "prepare-pack");
    }
    this.bar?.stop();
    const w = await this.write(mtimes);
    const copied = this.verbatim?.count ?? 0;
    const sources = this.verbatim?.packs ?? 0;
    const totals = { written: w.written, "written/delta": w.deltas, reused: w.reused, "reused/delta": w.reusedDeltas, "pack-reused": copied, "packs-reused": sources };
    for (const [k, v] of Object.entries(totals)) ctx.trace.data("pack-objects", k, v);
    if (s.progress) {
      ctx.err(`Total ${w.written} (delta ${w.deltas}), reused ${w.reused} (delta ${w.reusedDeltas}), pack-reused ${copied} (from ${sources})\n`);
    }
    return 0;
  }

  // ---- what to pack

  private fromList(): void {
    const { ctx, odb, algo } = this.repo;
    for (const line of ctx.stdin.records()) {
      if (line[0] === "-") {
        const oid = line.slice(1, 1 + algo.hexsz).toLowerCase();
        if (!isOid(oid, algo)) throw fatal(`expected edge object ID, got garbage:\n ${line}\n`);
        this.known ??= new Outsiders(this.repo, this.plan);
        this.known.root(oid);
        continue;
      }
      const oid = line.slice(0, algo.hexsz).toLowerCase();
      if (!isOid(oid, algo)) throw fatal(`expected object ID, got garbage:\n ${line}\n`);
      const name = line.slice(algo.hexsz + 1);
      this.add(oid, odb.tryInfo(oid, false)?.type ?? null, name);
    }
  }

  private *fromRevisions(): Steps {
    const { repo, s, plan } = this;
    const { ctx } = repo;
    const include: Start[] = [];
    const exclude: Oid[] = [];
    let not = false;
    const shallow: Oid[] = [];
    for (const line of ctx.stdin.records()) {
      if (line === "") break;
      if (line[0] === "-") {
        if (line === "--not") {
          not = !not;
          continue;
        }
        if (line.startsWith("--shallow ")) {
          const oid = line.slice(10, 10 + repo.algo.hexsz).toLowerCase();
          if (!isOid(oid, repo.algo)) throw fatal(`not an object name '${line.slice(10)}'`);
          shallow.push(oid);
          repo.grafts.set(oid, []);
          repo.shallow.add(oid);
          continue;
        }
        throw fatal(`not a rev '${line}'`);
      }
      const found = isOid(line, repo.algo) ? [{ oid: line, name: "", exclude: false }] : expandRevision(repo, line);
      if (!found) throw fatal(`bad revision '${line}'`, "REVISION_NOT_FOUND");
      for (const r of found) {
        if (!repo.odb.has(r.oid)) throw fatal(`bad object ${line.replace(/^\^/, "")}`, "OBJECT_NOT_FOUND");
        if (r.exclude !== not) exclude.push(r.oid);
        else include.push("path" in r && r.path !== undefined ? { oid: r.oid, name: r.path, path: r.path } : { oid: r.oid, name: "" });
      }
    }
    if (s.all) include.push(...refRoots(repo));
    if (s.reflog) include.push(...reflogRoots(repo));
    if (s.indexed) for (const r of indexRoots(repo)) include.push({ ...r, path: r.name! });
    if (s.thin && s.window > 0) this.known = new Outsiders(repo, plan);

    const packed = (oid: Oid): boolean => repo.odb.findPacked(oid) !== null;
    // What may be missing is not worth fetching either.
    if (s.missing !== "error" || s.bestEffortPromisor) repo.odb.options.fetchMissing = undefined;
    if (this.fromBitmaps(include, exclude)) return;
    const promised = this.promisorRule();
    const commits: Oid[] = [];
    const take = (oid: Oid, type: ObjectType, path: BStr): void => {
      if (type === "commit") commits.push(oid);
      else if (s.unpacked && packed(oid)) return;
      this.add(oid, type, path);
    };
    if (!s.pathWalk || !ctx.trace.region("pack-objects", "path-walk", () => this.byPath(include, exclude, promised, take))) {
      const list = listObjects(repo, {
        include,
        exclude,
        filter: s.filter,
        edge: (oid) => this.known?.root(oid),
        allEdges: s.thin && s.shallow,
        missing: (oid, type) => this.mayMiss(oid, type),
        want: promised ? (oid) => !promised(oid) : undefined,
        skipCommit: s.unpacked ? packed : undefined,
        sparse: s.sparse,
        checkBlobs: s.missing !== "error" || s.bestEffortPromisor,
      });
      for (const x of list) {
        take(x.oid, x.type, x.path);
        yield;
      }
    }
    if (this.islands && commits.length) {
      this.islands.spread(topoSort(commits.map((o) => repo.node(o))).map((n) => n.oid));
    }
    if (s.keepUnreachable) this.addUnreachable();
    if (s.packLoose) this.addLoose();
    if (s.unpackUnreachable) this.turnLoose();
  }

  /** Go through history path by path. False, after a complaint, when the usual way has to do. */
  private byPath(include: readonly Start[], exclude: readonly Oid[], promised: ((oid: Oid) => boolean) | null, take: (oid: Oid, type: ObjectType, path: BStr) => void): boolean {
    const { repo, s, plan } = this;
    const q = new RevisionQuery(repo, { objects: true, everything: true });
    for (const { oid, path } of include) q.addObject(oid, "", false, path);
    for (const oid of exclude) q.addObject(oid, "", true);
    q.parse([]);
    if (s.unpacked) q.skipPacks = () => true;
    q.settings.boundary = !s.shallow;
    q.extraHooks = { absent: (oid) => (promised?.(oid) ?? false) || (!repo.odb.has(oid) && this.mayMiss(oid, "commit")) };
    const o: PathWalkOptions = { prune: s.sparse, aggressive: s.shallow };
    const fits = !s.filter || filterPaths(repo, s.filter, o);
    if (fits) {
      const lenient = s.missing !== "error" || s.bestEffortPromisor;
      const walk = new PathWalk(q, o);
      for (const { path, type, oids } of walk.run()) {
        const name = path.startsWith("/") ? "" : path;
        for (const oid of oids) {
          if (walk.hidden.has(oid)) {
            this.count();
            if (s.thin) plan.addOutside(oid, type, name);
          } else if (!promised?.(oid) && !(lenient && type === "blob" && !repo.odb.has(oid) && this.mayMiss(oid, type))) take(oid, type, name);
        }
      }
      if (!walk.failed) return true;
    }
    repo.ctx.warning("failed to pack objects via path-walk");
    return false;
  }

  /** Bases of stored deltas that the receiver has, or gets before the objects of the plan. */
  private given: ((oid: Oid) => PackItem | null) | null = null;

  /** Find the objects with the help of bitmaps, if possible. */
  private fromBitmaps(include: readonly NamedObject[], exclude: readonly Oid[]): boolean {
    const { repo, s, plan } = this;
    const { config } = repo;
    if (!(s.useBitmap ?? (s.stdout && config.bool("pack.usebitmaps", true))) || s.unpacked || repo.shallow.size > 0 || repo.grafts.size > 0 || !this.elsewhere.none) return false;
    if (s.keepUnreachable || s.packLoose || s.unpackUnreachable) return false;
    if (s.filter && !canFilter(s.filter)) return false;
    const index = openBitmaps(repo);
    const walk = index && BitmapWalk.run(repo, index, { include: include.map((i) => i.oid), exclude, filter: s.filter });
    if (!walk) return false;
    const { source } = index!;
    if (this.chooser.any) {
      for (const o of walk.objects()) {
        if (this.chooser.wants(o.oid)) continue;
        this.noBitmap("as some objects are not being packed");
        walk.found.unset(o.bit);
      }
    }
    const rest = walk.found.clone();
    const packs = s.stdout && !s.incremental ? this.reusable(source.spans) : [];
    if (packs.length) {
      const copy = new VerbatimCopy(source, walk.found, packs);
      if (copy.count > 0) {
        this.verbatim = copy;
        rest.andNot(copy.bits);
        this.count(copy.count);
      }
    }
    for (const o of walk.objects()) {
      const it = rest.has(o.bit) ? plan.add(o.oid, o.type) : null;
      if (!it) continue;
      it.hash = o.hash;
      this.count();
    }
    const sent = new Map<Oid, PackItem>();
    this.given = (oid) => {
      const copied = this.verbatim?.has(oid) ?? false;
      const bit = copied || !s.thin || !walk.excluded ? -1 : walk.bitOf(oid);
      if (!copied && (bit < 0 || !walk.excluded!.has(bit))) return null;
      let it = sent.get(oid);
      if (!it) sent.set(oid, (it = new PackItem(oid, !copied)));
      return it;
    };
    this.sent = sent;
    return true;
  }
  private sent: ReadonlyMap<Oid, PackItem> = new Map();

  /** The packs that parts may be copied from as they are. */
  private reusable(spans: readonly PackSpan[]): PackSpan[] {
    const { config } = this.repo;
    const { local } = this.s;
    const kind = (config.has("pack.allowpackreuse") ? config.get("pack.allowpackreuse") ?? "true" : config.bool("feature.experimental", false) ? "multi" : "true").toLowerCase();
    const multi = kind === "multi";
    if (!multi && kind !== "single" && !config.bool("pack.allowpackreuse", true)) return [];
    return (multi ? spans : spans.slice(0, 1)).filter(({ pack }) => !this.chooser.keeps(pack) && (!local || pack.local));
  }

  /** Whether objects are left to the promisor remote. */
  private promisorRule(): ((oid: Oid) => boolean) | null {
    const { repo, s } = this;
    if (!s.excludePromisor && !s.bestEffortPromisor) return null;
    const packs = repo.odb.packs().filter((p) => p.has("promisor"));
    return (oid) => packs.some((p) => p.index.find(oid) >= 0) || (s.excludePromisor && !repo.odb.has(oid, true) && this.expected(oid));
  }
  private expectedOids: ReadonlySet<Oid> | null = null;
  /** Whether a promisor pack refers to the object. */
  private expected(oid: Oid): boolean {
    this.expectedOids ??= promisedObjects(this.repo);
    return this.expectedOids.has(oid);
  }

  private mayMiss(oid: Oid, type: string | null): boolean {
    const { s } = this;
    if (s.missing === "allow-any" || s.bestEffortPromisor) return type === "blob" || s.bestEffortPromisor;
    if (s.missing === "allow-promisor" || s.excludePromisor) {
      if (this.expected(oid)) return true;
    }
    if (type === "blob") throw fatal(`unable to read ${oid}`, "OBJECT_NOT_FOUND");
    return false;
  }

  private fromPacks(): void {
    const { repo, s, plan } = this;
    const lists = readPackNames(repo, repo.ctx.stdin.records(), s.stdinPacks === "follow" ? "^!" : "^");
    repo.odb.options.fetchMissing = undefined;
    const named = addFromPacks(plan, {
      include: lists.get("")!,
      exclude: lists.get("^")!,
      open: lists.get("!") ?? [],
      unpacked: s.unpacked,
      follow: s.stdinPacks === "follow",
      excludePromisor: s.excludePromisor,
      count: () => this.count(),
    });
    repo.ctx.trace.data("pack-objects", "stdin_packs_found", plan.items.length);
    repo.ctx.trace.data("pack-objects", "stdin_packs_hints", named);
  }

  private cruft(): Map<Oid, number> {
    const { repo, s, plan } = this;
    const lists = readPackNames(repo, repo.ctx.stdin.records(), "-");
    repo.odb.options.fetchMissing = undefined;
    let bar: Progress | null = null;
    const times = addCruft(plan, {
      keep: lists.get("")!,
      drop: lists.get("-")!,
      cutoff: s.cruftCutoff,
      chooser: this.chooser,
      count: (stage, n) => {
        if (!s.progress) return;
        const title = `${stage} cruft objects`;
        if (bar?.title !== title) {
          bar?.stop();
          bar = new Progress(repo.ctx, title, 0);
        }
        bar.update(n);
      },
    });
    (bar as Progress | null)?.stop();
    return times;
  }

  /** Tags that point at something in the pack, if asked for. */
  private addTags(): void {
    const { repo, plan } = this;
    for (const r of repo.refs.list("refs/tags/")) {
      if (!r.oid || repo.odb.tryInfo(r.oid)?.type !== "tag") continue;
      const end = unwrapTags(repo, r.oid);
      if (!plan.byOid.has(end.oid) || plan.byOid.get(end.oid)!.outside) continue;
      for (const t of end.tags) this.add(t.oid, "tag", t.tag);
    }
  }

  // ---- unreachable objects

  /** Our own packs that a repack is about to replace. */
  private *replacedPacks(): Generator<Pack> {
    for (const p of this.repo.odb.packs()) {
      if (p.local && !this.chooser.keeps(p) && !p.has("keep")) yield p;
    }
  }

  private addUnreachable(): void {
    for (const p of this.replacedPacks()) {
      const { offsets, positions } = p.order();
      for (let i = 0; i < offsets.length; i++) this.add(p.index.oidAt(positions[i]!), p.typeOf(offsets[i]!), "");
    }
  }

  private addLoose(): void {
    const { odb } = this.repo;
    for (const { oid } of odb.looseObjects()) {
      if (!this.plan.byOid.has(oid) && !odb.findPacked(oid)) this.add(oid, odb.tryInfo(oid, false)?.type ?? null, "");
    }
  }

  /** Unpack what is about to lose its pack, with the pack's age. */
  private turnLoose(): void {
    const { repo, plan, s } = this;
    const { odb } = repo;
    const times = s.unpackCutoff > 0 ? objectTimes(repo) : null;
    const keep = times && anyOld(times, s.unpackCutoff) ? recentObjects(repo, times, s.unpackCutoff) : null;
    const elsewhere = (oid: Oid): boolean => !odb.looseCopies(oid).next().done || [...odb.packedCopies(oid)].some(({ pack }) => !pack.local || this.chooser.keeps(pack));
    let loosened = 0;
    for (const p of this.replacedPacks()) {
      const own = p.has("mtimes") ? packTimes(repo, p) : null;
      const { index } = p;
      for (let i = 0; i < index.count; i++) {
        const oid = index.oidAt(i);
        const at = plan.byOid.get(oid);
        if ((at && !at.outside) || (keep && !keep.has(oid)) || elsewhere(oid)) continue;
        odb.loosen(oid, own ? own[i]! : Math.floor(p.mtime));
        loosened++;
      }
    }
    repo.ctx.trace.data("pack-objects", "loosen_unused_packed_objects/loosened", loosened);
  }

  // ---- output

  private async write(mtimes: Map<Oid, number> | null): Promise<PackWriter> {
    const { repo, s, plan, base } = this;
    const { ctx } = repo;
    const w = new PackWriter(repo, { ofsDelta: s.ofsDelta, level: s.level, reuseObject: s.reuseObject });
    let order = writingOrder(plan.items);
    const { islands } = this;
    if (islands?.hasCore) order = [...order.filter((i) => islands.inCore(i.oid)), ...order.filter((i) => !islands.inCore(i.oid))];
    const copied = this.verbatim?.count ?? 0;
    const total = plan.items.length + copied;
    const bar = total > 0 ? Progress.open(ctx, s.progress > (s.stdout ? 1 : 0), "Writing objects", total) : null;
    ctx.trace.enter("pack-objects", "write-pack-file");
    for (const line of this.elsewhere.used) ctx.out(`${line}\n`);
    if (base === null) {
      const { stdout } = ctx;
      const out = new PackOutput(repo, (b) => stdout.write(b));
      out.header(total);
      for (const done of this.verbatim?.write(out, { ofsDelta: s.ofsDelta }) ?? []) {
        bar?.update(done, out.size + repo.algo.rawsz);
        if (stdout.settle) await stdout.settle();
        await ctx.breathe();
      }
      for (const it of this.sent.values()) if (!it.outside) it.at = this.verbatim!.offsetOf(it.oid);
      for (const it of order) {
        for (const i of w.family(it)) {
          w.put(out, i);
          bar?.update(copied + w.written, out.size + repo.algo.rawsz);
          if (stdout.settle) await stdout.settle();
          await ctx.breathe();
        }
      }
      w.written += copied;
      out.finish();
      w.bytes = out.size;
    } else {
      const names = writePackFiles(repo, w, order, {
        base: ctx.abs(base),
        maxSize: s.maxPackSize || undefined,
        index: s.index,
        reverse: repo.config.bool("pack.writereverseindex", true),
        ...(mtimes ? { mtimes: (oid: Oid) => mtimes.get(oid)! } : {}),
        onProgress: (done) => bar?.update(done),
        ...(s.writeBitmap ? { onPack: (path: BStr, items: readonly PackItem[], sum: Oid) => {
          bar?.stop();
          this.writeBitmaps(path, items, sum);
        } } : {}),
      });
      for (const n of names) ctx.out(n + "\n");
    }
    bar?.stop();
    ctx.trace.data("pack-objects", "write_pack_file/wrote", total);
    ctx.trace.data("pack-objects", "write_pack_file/wrote_bytes", w.bytes);
    ctx.trace.leave("pack-objects", "write-pack-file");
    return w;
  }

  private writeBitmaps(path: BStr, items: readonly PackItem[], checksum: Oid): void {
    const { repo, s, plan } = this;
    const { ctx, config } = repo;
    if (items.length < plan.items.length) {
      this.noBitmap("packs are split due to pack.packSizeLimit");
      return;
    }
    if (!s.writeBitmap) return;
    const source = new ListSource(items.map((i) => ({ oid: i.oid, type: packTypeName(i.type) })), checksum);
    const hashes = config.bool("pack.writebitmaphashcache", true);
    try {
      const data = buildBitmaps(repo, {
        source,
        checksum,
        candidates: items.filter((i) => i.type === OBJ_COMMIT).map((i) => i.oid),
        previous: openBitmaps(repo),
        hash: hashes ? (bit) => items[bit]!.hash : null,
        lookupTable: config.bool("pack.writebitmaplookuptable", false),
        progress: s.progress > 0,
      });
      installFile({ ctx, repo }, path + ".bitmap", data, "tmp_bitmap_");
    } catch (e) {
      if (!(e instanceof NotClosed)) throw e;
      ctx.warning(`Failed to write bitmap index. Packfile doesn't have full closure (object ${e.oid} is missing)`);
      throw fatal("failed to write bitmap index");
    }
  }
}
