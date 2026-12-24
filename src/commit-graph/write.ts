import type { Oid } from "../objects/hash.js";
import { Pack } from "../objects/pack.js";
import { parseCommitLinks } from "../objects/commit.js";
import type { CommitNode, Repository } from "../repository.js";
import { createTemp, fanout, sealed } from "../packs/index-file.js";
import { S_IFDIR, S_IFMT } from "../platform/types.js";
import { concat, fromHex, isHex, putU32, toHex, type BStr } from "../util/bytes.js";
import { layChunks } from "../util/chunks.js";
import { fatal, GitError, isMissing } from "../util/errors.js";
import { mkdirs, readDirOrEmpty, removeFile } from "../util/fsutil.js";
import { LockFile } from "../util/lock.js";
import { Progress } from "../util/progress.js";
import { DEFAULT_BLOOM, encodeSettings, FULL_FILTER, makeFilter, NO_CHANGE, sameSettings, type BloomSettings } from "./bloom.js";
import { ChangeLister, treeProblem } from "./changes.js";
import { bloomChoice, GRAPH_CHAIN, GRAPH_DIR, GRAPH_FILE, graphUsable, layerPath, type CommitGraph } from "./graph.js";
import { GRAPH_SIGNATURE, HEADER, MORE_PARENTS, NO_PARENT, OVERFLOW, type GraphLayer } from "./layer.js";

/** Commits with more changes than this get a filter that matches everything. */
const MAX_CHANGES = 512;
const MAX_LEVEL = 0x3fffffff;
const BIG = 0x100000000;

export type SplitMode = "no" | "merge" | "no-merge" | "replace";

export interface GraphSource {
  kind: "packed" | "refs" | "packs" | "commits";
  /** Names of index files, or ids of commits. */
  list?: readonly BStr[];
}

export interface GraphWriteOptions {
  objectDir: BStr;
  source: GraphSource;
  /** Keep what the file has already. */
  append: boolean;
  split: SplitMode;
  /** Largest number of commits in a layer that is not the lowest; 0 for no limit. */
  maxCommits: number;
  /** How many times larger than the next one a layer has to be to stay. */
  sizeMultiple: number;
  /** Remove files that are in no chain and were not touched after this time; null for all. */
  expire: number | null;
  /** Null: as in the present file. */
  changedPaths: boolean | null;
  /** Most filters to make in one run; negative for all. */
  maxNewFilters: number;
  progress: boolean;
}

export const GRAPH_DEFAULTS: Omit<GraphWriteOptions, "objectDir" | "source"> = {
  append: false, split: "no", maxCommits: 0, sizeMultiple: 2, expire: null, changedPaths: null, maxNewFilters: -1, progress: false,
};

/** A commit of the new file. */
interface Row {
  readonly node: CommitNode;
  /** Topological level; 0 while unknown. */
  level: number;
  /** Date moved past those of all ancestors; -1 while unknown. */
  corrected: number;
  filter: Uint8Array | null;
}

/** Write a commit-graph, unless the settings are against it. False when the input made no sense. */
export function writeCommitGraph(repo: Repository, o: GraphWriteOptions): boolean {
  const { ctx } = repo;
  if (!repo.config.bool("core.commitgraph", true)) {
    ctx.warning("attempting to write a commit-graph, but 'core.commitGraph' is disabled");
    return true;
  }
  const { version } = bloomChoice(repo);
  if (version < -1 || version > 2) {
    ctx.warning(`attempting to write a commit-graph, but 'commitGraph.changedPathsVersion' (${version}) is not supported`);
    return true;
  }
  // The file is about the commits themselves.
  repo.seeStored();
  return !graphUsable(repo) || new GraphWriter(repo, o, repo.commitGraph).run();
}

/** Writes commit-graph files. */
class GraphWriter {
  private readonly blooms: BloomSettings | null;
  private readonly maxChanges: number;
  /** Where to start, with repetitions. */
  private seeds: Oid[] = [];
  private readonly rows = new Map<Oid, Row>();
  /** The commits of the new file, by name. */
  private oids: Oid[] = [];
  /** The layer the new one goes on. */
  private base: GraphLayer | null = null;

  constructor(
    private readonly repo: Repository,
    private readonly o: GraphWriteOptions,
    /** What there is now. */
    private readonly old: CommitGraph | null,
  ) {
    const env = (name: string, otherwise: number): number => Number(repo.ctx.env[`GIT_TEST_BLOOM_SETTINGS_${name}`] ?? otherwise);
    this.maxChanges = env("MAX_CHANGED_PATHS", MAX_CHANGES);
    if (o.changedPaths ?? (old?.top.bloom || repo.config.bool("commitgraph.changedpaths", false))) {
      const { version } = bloomChoice(repo);
      const from = old?.top.bloom ?? DEFAULT_BLOOM;
      this.blooms = { version: version > 0 ? version : from.version, hashes: env("NUM_HASHES", from.hashes), bits: env("BITS_PER_ENTRY", from.bits) };
    } else this.blooms = null;
  }

  private bar(title: string, total: number): Progress | null {
    return this.o.progress ? Progress.delayed(this.repo.ctx, title, total) : null;
  }

  /** False when the input made no sense, which has been reported. */
  run(): boolean {
    const { o, old } = this;
    if (!this.collect()) return false;
    // Made before the links are followed, which may fail.
    if (this.split && this.seeds.some((oid) => !old || old.find(oid) < 0)) this.homeOf(GRAPH_CHAIN);
    if (o.append && old) for (let i = 0; i < old.top.count; i++) this.seeds.push(old.top.oidAt(i));
    this.close();
    if (!this.oids.length && o.split !== "replace") return true;
    if (o.split === "merge" || o.split === "no-merge") this.merge();
    this.levels();
    const dated = this.repo.config.int("commitgraph.generationversion", 2) === 2 && (!this.base || this.under(this.base).every((l) => l.dated));
    if (dated) this.correct();
    if (this.blooms) this.filters(this.blooms);
    this.store(dated);
    return true;
  }
  private get split(): boolean {
    return this.o.split !== "no";
  }
  /** Path of one of our files, with its directory made if need be. */
  private homeOf(file: BStr): BStr {
    const { repo, o } = this;
    const path = `${o.objectDir}/${file}`;
    mkdirs(repo.ctx.fs, path.slice(0, path.lastIndexOf("/")), (d) => repo.adjustShared(d, true));
    return path;
  }
  private under(top: GraphLayer): GraphLayer[] {
    return this.old!.layers.filter((l) => l.below <= top.below);
  }

  // ---- which commits

  private collect(): boolean {
    const { repo, seeds } = this;
    const { source } = this.o;
    if (source.kind === "packs" || source.kind === "packed") return this.fromPacks(source.kind === "packs" ? source.list! : null);
    const found = new Set<Oid>();
    if (source.kind === "commits" && !source.list!.length) return true;
    const bar = this.bar(source.kind === "refs" ? "Collecting referenced commits" : "Collecting commits from input", 0);
    const add = (oid: Oid): void => {
      const c = repo.peelTo(oid, "commit", true);
      if (c) found.add(c);
      bar?.update(found.size);
    };
    if (source.kind === "refs") {
      for (const { oid } of repo.refs.list("refs/")) if (oid) add(oid);
    } else {
      for (const line of source.list!) {
        const named = line.length === repo.algo.hexsz && isHex(line);
        const type = named ? repo.odb.tryInfo(line.toLowerCase())?.type : undefined;
        if (!type || (type === "commit" && !this.parse(line.toLowerCase()))) {
          repo.ctx.error(named ? `invalid object: ${line}` : `unexpected non-hex object ID: ${line}`);
          return false;
        }
        add(line.toLowerCase());
      }
    }
    bar?.stop();
    seeds.push(...found);
    return true;
  }

  private fromPacks(names: readonly BStr[] | null): boolean {
    const { repo, seeds } = this;
    const { ctx, odb } = repo;
    if (names?.length === 0) return true;
    let packs: readonly Pack[];
    let bar: Progress | null;
    if (names) {
      bar = this.bar(`Finding commits for commit graph in ${names.length} pack${names.length === 1 ? "" : "s"}`, 0);
      const opened: Pack[] = [];
      for (const name of names) {
        const path = `${this.o.objectDir}/pack/${name}`;
        if (!name.endsWith(".idx") || !ctx.fs.stat(path) || !ctx.fs.stat(path.slice(0, -4) + ".pack")) {
          ctx.error(`error adding pack ${path}`);
          return false;
        }
        opened.push(new Pack(odb, path, 0, true));
      }
      packs = opened;
    } else {
      packs = odb.packs();
      bar = this.bar("Finding commits for commit graph among packed objects", packs.reduce((n, p) => n + p.index.count, 0));
    }
    let seen = 0;
    for (const p of packs) {
      const { offsets, positions } = p.order();
      for (let i = 0; i < offsets.length; i++) {
        if (p.typeOf(offsets[i]!) === "commit") seeds.push(p.index.oidAt(positions[i]!));
        seen++;
        bar?.update(seen);
      }
      if (names) p.close();
    }
    bar?.stop();
    return true;
  }

  /** What the object itself says, as the old graph could be wrong. Null after a complaint. */
  private parse(oid: Oid): CommitNode | null {
    const { repo } = this;
    const read = repo.odb.tryRead(oid);
    try {
      if (read?.type === "commit") return { oid, ...parseCommitLinks(read.data, repo.algo, oid), generation: 0, order: 0 };
    } catch (e) {
      if (!(e instanceof GitError)) throw e;
      repo.ctx.error(e.message);
    }
    if (!read) repo.ctx.error(`Could not read ${oid}`);
    return null;
  }
  private node(oid: Oid): CommitNode {
    const node = this.parse(oid);
    if (!node) throw fatal(`unable to parse commit ${oid}`, "OBJECT_CORRUPT");
    return node;
  }
  private take(oid: Oid): Row {
    const node = this.node(oid);
    const row: Row = { node, level: 0, corrected: -1, filter: null };
    this.rows.set(oid, row);
    return row;
  }

  /** Adds everything the starting points lead to, except for what lower layers have. */
  private close(): void {
    const { o, old, seeds } = this;
    const split = o.split === "merge" || o.split === "no-merge";
    this.step("Loading known commits in commit graph", seeds.length);
    const bar = this.bar("Expanding reachable commits in commit graph", 0);
    const reached = new Set(seeds);
    const todo = [...reached];
    const extra = seeds.length - reached.size;
    while (todo.length) {
      const oid = todo.pop()!;
      if (split && old && old.find(oid) >= 0) continue;
      for (const p of this.take(oid).node.parents) {
        if (reached.has(p)) continue;
        reached.add(p);
        todo.push(p);
      }
      bar?.update(reached.size + extra);
    }
    const all = reached.size + extra;
    if (all) bar?.update(all);
    bar?.stop();
    this.step("Clearing commit marks in commit graph", all);
    // Repetitions are passed over, also the last ones.
    let last = "";
    for (const oid of reached) if (oid > last) last = oid;
    this.step("Finding extra edges in commit graph", all, all - Math.max(0, seeds.filter((x) => x === last).length - 1));
    this.oids = [...this.rows.keys()].sort();
  }
  /** Something that takes no time here, but is expected to be told about. */
  private step(title: string, total: number, done = total): void {
    if (!done) return;
    const bar = this.bar(title, total);
    bar?.update(done);
    bar?.stop();
  }

  /** Chooses how many of the present layers stay, and takes the commits of the others. */
  private merge(): void {
    const { o, old, repo } = this;
    let top = old?.top ?? null;
    let size = this.oids.length;
    const mine = (l: GraphLayer): boolean => l.path.startsWith(`${o.objectDir}/`);
    if (o.split === "merge") {
      while (top && mine(top) && (top.count <= o.sizeMultiple * size || (o.maxCommits > 0 && size > o.maxCommits))) {
        size += top.count;
        this.step("Merging commit-graph", 0, top.count);
        top = top.base;
      }
    }
    // The single file of another directory cannot be a layer.
    while (top && !mine(top) && top.path.endsWith(`/${GRAPH_FILE}`)) top = top.base;
    this.base = top;
    const from = top ? top.below + top.count : 0;
    for (let i = from; old && i < old.count; i++) {
      const oid = old.oidAt(i);
      if (!this.rows.has(oid) && repo.odb.has(oid)) this.take(oid);
    }
    this.oids = [...this.rows.keys()].sort();
    this.step("Scanning merged commits", this.oids.length);
  }

  // ---- numbers

  /** Calls `f` for commits with their parents first. */
  private upwards(known: (r: Row) => boolean, f: (r: Row) => void): number {
    let steps = 0;
    for (const oid of this.oids) {
      const stack = [this.rows.get(oid)!];
      while (stack.length) {
        const r = stack[stack.length - 1]!;
        let ready = true;
        if (!known(r)) {
          for (const p of r.node.parents) {
            const q = this.rows.get(p);
            if (!q || known(q)) continue;
            stack.push(q);
            ready = false;
          }
          if (ready) {
            f(r);
            steps++;
          }
        }
        if (ready) stack.pop();
      }
    }
    return steps;
  }
  private levels(): void {
    const bar = this.bar("Computing commit graph topological levels", this.oids.length);
    const { old } = this;
    if (this.split && old) {
      for (const [oid, r] of this.rows) {
        const pos = old.find(oid);
        if (pos >= 0) r.level = old.level(pos);
      }
    }
    const below = (p: Oid): number => this.rows.get(p)?.level ?? this.below(p, (g, pos) => g.level(pos));
    const steps = this.upwards((r) => r.level > 0, (r) => {
      r.level = Math.min(MAX_LEVEL, r.node.parents.reduce((m, p) => Math.max(m, below(p)), 0) + 1);
    });
    this.repo.ctx.trace.data("commit-graph", "generation-dfs-steps", steps);
    if (this.oids.length) bar?.update(this.oids.length);
    bar?.stop();
  }
  private correct(): void {
    const { old } = this;
    const bar = this.bar("Computing commit graph generation numbers", this.oids.length);
    if (this.split && old?.dated) {
      for (const [oid, r] of this.rows) {
        const pos = old.find(oid);
        if (pos >= 0) r.corrected = old.correctedDate(pos);
      }
    }
    const date = (p: Oid): number => this.rows.get(p)?.corrected ?? this.below(p, (g, pos) => g.correctedDate(pos));
    const steps = this.upwards((r) => r.corrected >= 0, (r) => {
      r.corrected = r.node.parents.reduce((m, p) => Math.max(m, date(p) + 1), Math.max(1, r.node.date));
    });
    this.repo.ctx.trace.data("commit-graph", "generation-dfs-steps", steps);
    if (this.oids.length) bar?.update(this.oids.length);
    bar?.stop();
  }
  /** Asks the layers that stay about a commit. */
  private below(oid: Oid, f: (g: CommitGraph, pos: number) => number): number {
    const pos = this.old?.find(oid) ?? -1;
    if (pos < 0) throw fatal(`unable to parse commit ${oid}`, "OBJECT_NOT_FOUND");
    return f(this.old!, pos);
  }

  private filters(s: BloomSettings): void {
    const { o, old, repo, oids } = this;
    const { trace } = repo.ctx;
    trace.dataJson("bloom", "settings", { hash_version: s.version, num_hashes: s.hashes, bits_per_entry: s.bits, max_changed_paths: this.maxChanges });
    const bar = this.bar("Computing commit changed paths Bloom filters", oids.length);
    const lister = new ChangeLister(repo);
    const count = { computed: 0, left: 0, empty: 0, large: 0, upgraded: 0 };
    const parentTree = (n: CommitNode): Oid | null => (n.parents.length ? (this.rows.get(n.parents[0]!)?.node.tree ?? this.node(n.parents[0]!).tree) : null);
    // With a limit it matters who comes first.
    const { kind } = o.source;
    const oldestFirst = (a: Oid, b: Oid): number => {
      const [x, y] = [this.rows.get(a)!, this.rows.get(b)!];
      return x.corrected - y.corrected || x.node.date - y.node.date;
    };
    const turns = kind === "packs" || kind === "packed" ? new Set([...this.seeds.filter((x) => this.rows.has(x)), ...oids]) : [...oids].sort(oldestFirst);
    const room = (): boolean => o.maxNewFilters < 0 || count.computed < o.maxNewFilters;
    let turn = 0;
    for (const oid of turns) {
      const r = this.rows.get(oid)!;
      const pos = old ? old.find(oid) : -1;
      if (pos >= 0) {
        const { layer, row } = old!.layerOf(pos);
        const had = layer.bloom && layer.filter(row);
        if (had?.length && layer.bloom!.hashes === s.hashes && layer.bloom!.bits === s.bits) {
          if (sameSettings(layer.bloom!, s)) r.filter = had;
          else if (room() && lister.plain(r.node.tree) && (!r.node.parents.length || lister.plain(parentTree(r.node)!))) {
            r.filter = had;
            count.upgraded++;
          }
        }
      }
      if (!r.filter && room()) {
        count.computed++;
        try {
          const paths = lister.between(parentTree(r.node), r.node.tree, this.maxChanges);
          if (paths.size > this.maxChanges) {
            r.filter = FULL_FILTER;
            count.large++;
          } else r.filter = makeFilter(paths, s);
          if (r.filter === NO_CHANGE) count.empty++;
        } catch (e) {
          const parent = r.node.parents[0];
          throw treeProblem(e, parent !== undefined && !repo.odb.has(parentTree(r.node)!) ? parent : oid);
        }
      } else count.left++;
      turn++;
      bar?.update(turn);
    }
    trace.data("commit-graph", "filter-computed", count.computed);
    trace.data("commit-graph", "filter-not-computed", count.left - count.upgraded);
    trace.data("commit-graph", "filter-trunc-empty", count.empty);
    trace.data("commit-graph", "filter-trunc-large", count.large);
    trace.data("commit-graph", "filter-upgraded", count.upgraded);
    bar?.stop();
  }

  // ---- the file

  /** What goes into the file, and the number of chunks and entries in it. */
  private encode(dated: boolean): { data: Uint8Array; chunks: number; told: number } {
    const { repo, oids, base, blooms } = this;
    const { algo, ctx } = repo;
    const { rawsz } = algo;
    const n = oids.length;
    const place = new Map(oids.map((oid, i) => [oid, i]));
    const from = base ? base.below + base.count : 0;
    const position = (oid: Oid): number => {
      const i = place.get(oid);
      return i !== undefined ? from + i : this.below(oid, (_, pos) => pos);
    };
    const names = new Uint8Array(n * rawsz);
    const rows = new Uint8Array(n * (rawsz + 16));
    const offsets = new Uint8Array(n * 4);
    const edges: number[] = [];
    const overflow: number[] = [];
    oids.forEach((oid, i) => {
      const { node, level, corrected } = this.rows.get(oid)!;
      const { parents } = node;
      fromHex(oid, names, i * rawsz);
      const at = i * (rawsz + 16);
      fromHex(node.tree, rows, at);
      putU32(rows, at + rawsz, parents.length ? position(parents[0]!) : NO_PARENT);
      if (parents.length <= 2) putU32(rows, at + rawsz + 4, parents.length === 2 ? position(parents[1]!) : NO_PARENT);
      else {
        putU32(rows, at + rawsz + 4, MORE_PARENTS + edges.length);
        parents.slice(1).forEach((p, k) => edges.push(position(p) + (k === parents.length - 2 ? MORE_PARENTS : 0)));
      }
      putU32(rows, at + rawsz + 8, level * 4 + (Math.floor(node.date / BIG) % 4));
      putU32(rows, at + rawsz + 12, node.date % BIG);
      const ahead = corrected - node.date;
      if (ahead < OVERFLOW) putU32(offsets, i * 4, ahead);
      else {
        putU32(offsets, i * 4, OVERFLOW + overflow.length / 2);
        overflow.push(Math.floor(ahead / BIG), ahead % BIG);
      }
    });
    const words = (list: readonly number[]): Uint8Array => {
      const b = new Uint8Array(list.length * 4);
      list.forEach((v, i) => putU32(b, i * 4, v));
      return b;
    };
    const chunks = [{ name: "OIDF", data: fanout(n, (i) => names[i * rawsz]!) }, { name: "OIDL", data: names }, { name: "CDAT", data: rows }];
    if (dated) chunks.push({ name: "GDA2", data: offsets });
    if (dated && overflow.length) chunks.push({ name: "GDO2", data: words(overflow) });
    if (edges.length) chunks.push({ name: "EDGE", data: words(edges) });
    if (blooms) {
      const list = oids.map((oid) => this.rows.get(oid)!.filter ?? new Uint8Array(0));
      let end = 0;
      chunks.push({ name: "BIDX", data: words(list.map((f) => (end += f.length))) });
      chunks.push({ name: "BDAT", data: concat([encodeSettings(blooms), ...list]) });
    }
    const passes = chunks.length;
    const below = base ? this.under(base) : [];
    if (below.length) chunks.push({ name: "BASE", data: concat(below.map((l) => fromHex(l.checksum))) });
    const header = new Uint8Array(HEADER);
    putU32(header, 0, GRAPH_SIGNATURE);
    header.set([1, algo.version, chunks.length, below.length], 4);
    return { data: sealed(ctx.platform, algo, [header, ...layChunks(HEADER, chunks)]), chunks: chunks.length, told: passes * n };
  }

  private store(dated: boolean): void {
    const { repo, o, base, old } = this;
    const { ctx } = repo;
    const { fs } = ctx;
    const { objectDir } = o;
    const { split } = this;
    const lock = LockFile.take(ctx, this.homeOf(split ? GRAPH_CHAIN : GRAPH_FILE), { mode: 0o444 });
    try {
      const { data, chunks, told } = this.encode(dated);
      const bar = this.bar(`Writing out commit graph in ${chunks} passes`, chunks * this.oids.length);
      if (told) bar?.update(told);
      bar?.stop();
      const chain = base ? this.under(base).map((l) => l.name) : [];
      const before = (old?.layers ?? []).map((l) => ({ name: l.name, path: l.path }));
      // An open file cannot be replaced everywhere.
      repo.resetCommitGraph();
      if (split) {
        const name = this.putLayer(data);
        const flat = `${objectDir}/${GRAPH_FILE}`;
        if (base?.path === flat) fs.rename(flat, layerPath(objectDir, chain[chain.length - 1]!));
        chain.push(name);
      }
      lock.write(split ? chain.map((c) => c + "\n").join("") : data);
      if (repo.fsyncs("commit-graph")) lock.sync();
      lock.closeFile();
      repo.adjustShared(lock.lockPath, false);
      lock.commit();
      removeFile(fs, `${objectDir}/${split ? GRAPH_FILE : GRAPH_CHAIN}`);
      this.sweep(new Set(chain), split ? before : []);
    } finally {
      lock.rollback();
    }
  }

  /** Returns the name of the new layer. */
  private putLayer(data: Uint8Array): Oid {
    const { repo, o } = this;
    const { ctx } = repo;
    const { fs } = ctx;
    const { fd, path } = createTemp({ ctx, repo }, `${o.objectDir}/${GRAPH_DIR}`, "tmp_graph_", 0o444);
    try {
      fs.write(fd, data);
      if (repo.fsyncs("commit-graph")) repo.ctx.sync(fd);
    } finally {
      fs.close(fd);
    }
    repo.adjustShared(path, false);
    const name = toHex(data, data.length - repo.algo.rawsz);
    fs.rename(path, layerPath(o.objectDir, name));
    return name;
  }

  /** Remove layers that are in no chain, once they are old enough. */
  private sweep(chain: ReadonlySet<Oid>, before: readonly { name: Oid; path: BStr }[]): void {
    const { o, repo } = this;
    const { fs, platform } = repo.ctx;
    const dir = `${o.objectDir}/${GRAPH_DIR}`;
    const now = Math.floor(platform.now() / 1000);
    for (const { name, path } of before) {
      if (chain.has(name) || !path.startsWith(`${dir}/`)) continue;
      // Whoever has just read the old chain gets some time to open them.
      try {
        fs.utimes(path, now, now);
      } catch (e) {
        if (!isMissing(e)) throw e;
      }
    }
    for (const { name } of readDirOrEmpty(fs, dir)) {
      if (!name.endsWith(".graph") || chain.has(name.slice("graph-".length, -".graph".length))) continue;
      const st = fs.lstat(`${dir}/${name}`);
      if (!st || (st.mode & S_IFMT) === S_IFDIR || (o.expire !== null && st.mtimeSec > o.expire)) continue;
      removeFile(fs, `${dir}/${name}`);
    }
  }
}
