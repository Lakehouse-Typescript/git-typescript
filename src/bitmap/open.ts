import type { ObjectType, Oid } from "../objects/hash.js";
import type { MultiPackIndex } from "../objects/midx.js";
import type { Repository } from "../repository.js";
import { u32, type BStr } from "../util/bytes.js";
import { GitError } from "../util/errors.js";
import { readOrNull } from "../util/fsutil.js";
import type { Bits } from "./bits.js";
import { BitmapFile, TYPE_ORDER } from "./file.js";
import type { PseudoMerge } from "./pseudo-merge-file.js";
import { MidxSource, MissingOrder, PackSource, storedOrder, type PackedSource } from "./source.js";

/** The bitmaps of a repository: those of one pack, or of an index over many packs. */
export class BitmapIndex {
  private readonly typeSets = new Map<ObjectType, Bits>();

  constructor(
    readonly source: PackedSource,
    /** One file, or one for each layer of a chain, the lowest first. */
    readonly files: readonly BitmapFile[],
    /** Set when it belongs to an index over many packs. */
    readonly midx: MultiPackIndex | null,
  ) {}

  /** How many commits have a bitmap. */
  get count(): number {
    return this.files.reduce((n, f) => n + f.count, 0);
  }
  /** Everything a commit leads to, or null when nobody noted that. Not to be changed. */
  get(oid: Oid): Bits | null {
    for (let i = this.files.length - 1; i >= 0; i--) {
      const bits = this.files[i]!.get(oid);
      if (bits) return bits;
    }
    return null;
  }
  ofType(type: ObjectType): Bits {
    let bits = this.typeSets.get(type);
    if (!bits) {
      const [first, ...more] = this.files.map((f) => f.typeBits(type));
      bits = more.reduce((a, b) => a.or(b), first!);
      this.typeSets.set(type, bits);
    }
    return bits;
  }
  typeOf(bit: number): ObjectType | null {
    return TYPE_ORDER.find((t) => this.ofType(t).has(bit)) ?? null;
  }
  nameHash(bit: number): number {
    for (let i = this.files.length - 1; i >= 0; i--) if (bit >= this.files[i]!.first) return this.files[i]!.nameHash(bit);
    return 0;
  }
  get merges(): PseudoMerge[] {
    return this.files.flatMap((f) => f.merges?.all ?? []);
  }
  mergesOf(bit: number): PseudoMerge[] {
    return this.files.flatMap((f) => f.merges?.of(bit) ?? []);
  }
}

const report = (repo: Repository, e: unknown): void => {
  if (!(e instanceof GitError)) throw e;
  for (const line of e.message.split("\n")) repo.ctx.error(line);
};

/** The bitmaps to use; null when there are none, or, after a complaint, when they are damaged. */
export function openBitmaps(repo: Repository): BitmapIndex | null {
  const { ctx, odb, algo } = repo;
  let found: BitmapIndex | null = null;
  for (const midx of odb.midxes()) {
    const hit: BitmapIndex | null = found ? null : openMidxBitmaps(repo, midx);
    if (hit) found = hit;
  }
  for (const pack of odb.packs()) {
    if (!pack.has("bitmap")) continue;
    if (found) {
      ctx.trace.data("bitmap", "ignoring extra bitmap file", odb.shown(pack.packPath));
      continue;
    }
    const data = readOrNull(ctx.fs, pack.sidecar("bitmap"));
    if (!data) continue;
    ctx.trace.data("bitmap", "opened bitmap file", odb.shown(pack.packPath));
    try {
      const source = new PackSource(pack);
      found = new BitmapIndex(source, [new BitmapFile(data, source, 0, algo.rawsz)], null);
    } catch (e) {
      report(repo, e);
      return null;
    }
  }
  return found;
}

/** Where the bitmaps of an index are; the same name with .rev has the order of the bits. */
export const midxSidecar = (midx: MultiPackIndex, ext: "bitmap" | "rev"): BStr => `${midx.path.slice(0, midx.path.lastIndexOf("/"))}/multi-pack-index-${midx.checksum}.${ext}`;

function openMidxBitmaps(repo: Repository, top: MultiPackIndex): BitmapIndex | null {
  const { ctx, odb, algo } = repo;
  const files: { midx: MultiPackIndex; data: Uint8Array }[] = [];
  for (const midx of top.layers()) {
    const data = readOrNull(ctx.fs, midxSidecar(midx, "bitmap"));
    if (!data) return null;
    files.push({ midx, data });
  }
  const packs = new Map(odb.packs().map((p) => [`${p.idxPath}`, p]));
  try {
    const out: BitmapFile[] = [];
    let source: MidxSource | null = null;
    for (const { midx, data } of files) {
      source = new MidxSource(
        midx,
        (name) => {
          const pack = packs.get(`${top.packDir}/${name}`);
          if (!pack) throw new GitError("NOT_FOUND", `could not open pack ${name}`);
          return pack;
        },
        (layer) => orderOf(repo, layer),
      );
      const file = new BitmapFile(data, source, midx.below, algo.rawsz);
      if (file.checksum !== midx.checksum) throw new GitError("OBJECT_CORRUPT", "checksum doesn't match in MIDX and bitmap");
      out.push(file);
    }
    return new BitmapIndex(source!, out, top);
  } catch (e) {
    if (e instanceof MissingOrder) ctx.warning("multi-pack bitmap is missing required reverse index");
    else report(repo, e);
    return null;
  }
}

/** The order of the bits, from the index or from a file of its own. */
export function orderOf(repo: Repository, midx: MultiPackIndex): Uint32Array | null {
  const { ctx } = repo;
  const stored = ctx.envBool("GIT_TEST_MIDX_READ_RIDX", true) ? storedOrder(midx) : null;
  if (stored) {
    ctx.trace.data("load_midx_revindex", "source", "midx");
    return stored;
  }
  const b = readOrNull(ctx.fs, midxSidecar(midx, "rev"));
  if (!b || b.length !== 12 + midx.count * 4 + 2 * midx.home.algo.rawsz) return null;
  ctx.trace.data("load_midx_revindex", "source", "rev");
  return Uint32Array.from({ length: midx.count }, (_, i) => u32(b, 12 + i * 4) - midx.below);
}
