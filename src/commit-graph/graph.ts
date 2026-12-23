import type { Oid } from "../objects/hash.js";
import type { CommitNode, Repository } from "../repository.js";
import { bin, fromHex, isHex, toHex, u32, type BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { readOrNull } from "../util/fsutil.js";
import { sameSettings, type BloomSettings } from "./bloom.js";
import { GraphLayer, MORE_PARENTS, NO_PARENT, type GraphHome, type GraphWants } from "./layer.js";

export const GRAPH_FILE = "info/commit-graph";
export const GRAPH_DIR = "info/commit-graphs";
export const GRAPH_CHAIN = `${GRAPH_DIR}/commit-graph-chain`;
export const layerPath = (objectDir: BStr, checksum: Oid): BStr => `${objectDir}/${GRAPH_DIR}/graph-${checksum}.graph`;

/** The links between commits, from one file or a chain of them. */
export class CommitGraph {
  /** The top layer is last. */
  readonly layers: readonly GraphLayer[];
  readonly count: number;
  /** All layers have what corrected dates need. */
  readonly dated: boolean;
  /** Where commits are whose names came up as parents. */
  private readonly places = new Map<Oid, number>();
  private readonly rawsz: number;

  constructor(
    readonly top: GraphLayer,
    /** Set when some layers of the chain could not be used. */
    readonly incomplete = false,
  ) {
    const all: GraphLayer[] = [];
    for (let l: GraphLayer | null = top; l; l = l.base) all.unshift(l);
    this.layers = all;
    this.count = top.below + top.count;
    this.dated = all.every((l) => l.dated);
    this.rawsz = top.home.algo.rawsz;
  }

  /** The layer with a position, or the error a file with impossible links gives. */
  private at(pos: number): GraphLayer {
    for (let l: GraphLayer | null = this.top; l; l = l.base) if (pos >= l.below && pos < l.below + l.count) return l;
    throw fatal(`invalid parent position ${pos}`, "OBJECT_CORRUPT");
  }
  layerOf(pos: number): { layer: GraphLayer; row: number } {
    const layer = this.at(pos);
    return { layer, row: pos - layer.below };
  }
  oidAt(pos: number): Oid {
    const l = this.at(pos);
    return l.oidAt(pos - l.below);
  }
  /** Position of a commit, or -1. */
  find(oid: Oid): number {
    const known = this.places.get(oid);
    if (known !== undefined) return known;
    const raw = fromHex(oid);
    for (let l: GraphLayer | null = this.top; l; l = l.base) {
      const i = l.find(raw);
      if (i >= 0) return l.below + i;
    }
    return -1;
  }

  /** Positions of the parents; null, after a complaint, when the file does not have them all. */
  parentsAt(pos: number): number[] | null {
    const l = this.at(pos);
    const { rawsz } = this;
    const row = l.row(pos - l.below);
    const there = (p: number): number => {
      this.at(p);
      return p;
    };
    const a = u32(row, rawsz);
    const b = u32(row, rawsz + 4);
    if (a === NO_PARENT) return [];
    if (b === NO_PARENT) return [a];
    if (b < MORE_PARENTS) return [a, b];
    const out = [there(a)];
    for (let i = b - MORE_PARENTS; ; i++) {
      const e = l.edge(i);
      if (e === null) {
        l.home.error("commit-graph extra-edges pointer out of bounds");
        return null;
      }
      out.push(there(e % MORE_PARENTS));
      if (e >= MORE_PARENTS) return out;
    }
  }

  nodeAt(pos: number, oid: Oid = this.oidAt(pos)): CommitNode | null {
    const at = this.parentsAt(pos);
    if (!at) return null;
    const parents = at.map((p) => {
      const o = this.oidAt(p);
      this.places.set(o, p);
      return o;
    });
    const l = this.at(pos);
    const { rawsz } = this;
    const row = l.row(pos - l.below);
    const high = u32(row, rawsz + 8);
    const date = (high % 4) * 0x100000000 + u32(row, rawsz + 12);
    const generation = high >>> 2;
    // Dies when the correction cannot be found, which means that the file is damaged.
    const order = this.dated ? date + l.dateOffset(pos - l.below) : generation;
    return { oid, tree: toHex(row, 0, rawsz), parents, date, generation, order };
  }
  get(oid: Oid): CommitNode | null {
    const pos = this.find(oid);
    if (pos < 0) return null;
    this.places.delete(oid);
    return this.nodeAt(pos, oid);
  }

  level(pos: number): number {
    const l = this.at(pos);
    return u32(l.row(pos - l.below), this.rawsz + 8) >>> 2;
  }
  /** The date of a commit, moved past those of all its ancestors. */
  correctedDate(pos: number): number {
    const l = this.at(pos);
    const row = l.row(pos - l.below);
    const { rawsz } = this;
    return (u32(row, rawsz + 8) % 4) * 0x100000000 + u32(row, rawsz + 12) + l.dateOffset(pos - l.below);
  }

  /** Settings of the filters that can be used: those of the highest layer that has any. */
  get bloom(): BloomSettings | null {
    for (let l: GraphLayer | null = this.top; l; l = l.base) if (l.bloom) return l.bloom;
    return null;
  }

  close(): void {
    for (const l of this.layers) l.close();
  }
}

/** Filters made with other settings than those of the highest layer that has some are not used. */
function alignBlooms(home: GraphHome, top: GraphLayer): void {
  let want: BloomSettings | null = null;
  for (let l: GraphLayer | null = top; l; l = l.base) {
    if (!l.bloom) continue;
    want ??= l.bloom;
    if (sameSettings(want, l.bloom)) continue;
    home.warning(`disabling Bloom filters for commit-graph layer '${l.name}' due to incompatible settings`);
    l.dropBlooms();
  }
}

/** Names in the chain file; null when there is none, "short" when it is too small for one. */
export function readGraphChain(home: GraphHome, objectDir: BStr): BStr[] | "short" | null {
  const b = readOrNull(home.fs, `${objectDir}/${GRAPH_CHAIN}`);
  if (!b || b.length === 0) return null;
  const { hexsz } = home.algo;
  if (b.length < hexsz) {
    home.warning("commit-graph chain file too small");
    return "short";
  }
  return bin(b).split("\n").slice(0, Math.floor(b.length / (hexsz + 1)));
}

/** Whether the names of base layers in a file are those of the layers below it. */
function fits(home: GraphHome, layer: GraphLayer, below: GraphLayer | null, depth: number): boolean {
  if (depth === 0) return true;
  const { bases } = layer;
  const { rawsz } = home.algo;
  if (!bases) {
    home.warning("commit-graph has no base graphs chunk");
    return false;
  }
  if (Math.floor(bases.size / rawsz) < depth) {
    home.warning("commit-graph base graphs chunk is too small");
    return false;
  }
  let l = below;
  for (let i = depth - 1; i >= 0; i--, l = l!.base) {
    if (toHex(layer.file.slice(bases.at + i * rawsz, rawsz)) === l!.checksum) continue;
    home.warning("commit-graph chain does not match");
    return false;
  }
  return true;
}

/** Layers of a chain can be in any of the object directories. Stops at the first one that cannot be used. */
export function openGraphChain(home: GraphHome, dirs: readonly BStr[], names: readonly BStr[], wants: GraphWants): CommitGraph | null {
  let top: GraphLayer | null = null;
  let depth = 0;
  for (const name of names) {
    const { hexsz } = home.algo;
    if (name.length < hexsz || !isHex(name.slice(0, hexsz))) {
      home.warning(`invalid commit-graph chain: line '${name}' not a hash`);
      break;
    }
    let layer: GraphLayer | null = null;
    for (const dir of dirs) if ((layer = GraphLayer.open(home, layerPath(dir, name), wants))) break;
    if (!layer || !fits(home, layer, top, depth)) {
      layer?.close();
      home.warning("unable to find all commit-graph files");
      break;
    }
    layer.given = name.slice(0, hexsz);
    layer.base = top;
    layer.below = top ? top.below + top.count : 0;
    top = layer;
    depth++;
  }
  if (!top) return null;
  alignBlooms(home, top);
  return new CommitGraph(top, depth < names.length);
}

export function openFlatGraph(home: GraphHome, objectDir: BStr, wants: GraphWants): CommitGraph | null {
  const layer = GraphLayer.open(home, `${objectDir}/${GRAPH_FILE}`, wants);
  return layer && new CommitGraph(layer);
}

/** What the configuration says about Bloom filters. */
export function bloomChoice(repo: Repository): { read: boolean; version: number } {
  const version = repo.config.int("commitgraph.changedpathsversion", repo.config.bool("commitgraph.readchangedpaths", true) ? -1 : 0);
  return { read: version !== 0, version };
}

export const graphWants = (repo: Repository): GraphWants => ({ dates: repo.config.int("commitgraph.generationversion", 2) >= 2, blooms: bloomChoice(repo).read });

/** Links that are not those in the objects make a commit-graph useless. */
export function graphUsable(repo: Repository): boolean {
  return !repo.odb.replacements?.().size && !repo.grafts.size;
}

export const graphHome = (repo: Repository): GraphHome => ({ fs: repo.ctx.fs, algo: repo.algo, error: (m) => repo.ctx.error(m), warning: (m) => repo.ctx.warning(m) });

/** The commit-graph of a repository or of what it borrows objects from. */
export function openCommitGraph(repo: Repository): CommitGraph | null {
  const home = graphHome(repo);
  const wants = graphWants(repo);
  const dirs = repo.odb.directories();
  for (const dir of dirs) {
    const flat = openFlatGraph(home, dir, wants);
    if (flat) return flat;
    const names = readGraphChain(home, dir);
    const chain = names === null || names === "short" ? null : openGraphChain(home, dirs, names, wants);
    if (chain) return chain;
  }
  return null;
}
