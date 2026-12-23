import { buildBitmaps } from "../bitmap/build.js";
import { midxSource, openBitmaps } from "../bitmap/open.js";
import { NotClosed } from "../bitmap/reach.js";
import { LayeredSource, ListSource, MissingOrder, type BitSource } from "../bitmap/source.js";
import { isOid, type Oid } from "../objects/hash.js";
import type { MultiPackIndex } from "../objects/midx.js";
import { promisedObjects } from "../objects/promised.js";
import type { Repository } from "../repository.js";
import { walkCommits } from "../revision/graph.js";
import { bin, lines, toHex, type BStr } from "../util/bytes.js";
import { fatal, strerror } from "../util/errors.js";
import { refRoots } from "./roots.js";
import type { Selection } from "./midx-write.js";

export interface MidxBitmapOptions {
  /** Lists the tips of refs as they were; those marked with "+" are preferred. */
  refsSnapshot?: BStr | null;
  hashCache: boolean;
  progress?: boolean;
}

/** The objects below a new layer; null, after a complaint, when their order is unknown. */
export function sourceBelow(repo: Repository, base: MultiPackIndex): BitSource | null {
  try {
    return midxSource(repo, base);
  } catch (e) {
    if (!(e instanceof MissingOrder)) throw e;
    repo.ctx.error(`could not load reverse index for MIDX ${e.midx.checksum}`);
    return null;
  }
}

function snapshotLines(repo: Repository, file: BStr): BStr[] {
  const { ctx } = repo;
  try {
    return lines(bin(ctx.fs.readFile(ctx.abs(file))));
  } catch (e) {
    throw fatal(`could not open '${file}' for reading: ${strerror(e)}`, "NOT_FOUND");
  }
}

/** Bitmaps for an index in the making; null, after a complaint, when objects are missing. */
export function midxBitmaps(repo: Repository, dir: BStr, s: Selection, checksum: Oid, below: BitSource | null, o: MidxBitmapOptions): Uint8Array | null {
  const { ctx, odb, config } = repo;
  const { rawsz } = repo.algo;
  const packs = new Map(odb.packs().map((p) => [p.idxPath, p]));
  const files = s.members.map((name) => packs.get(`${dir}/${name}`)!);
  const items = Array.from(s.order!, (row) => ({ oid: toHex(s.names, row * rawsz, (row + 1) * rawsz), type: files[s.pack[row]!]!.typeOf(s.offset[row]!) }));
  const own = new ListSource(items, checksum);
  const source = below ? new LayeredSource(below, own) : own;
  const first = below?.count ?? 0;

  const preferred = new Set<Oid>();
  const tips: Oid[] = [];
  if (o.refsSnapshot) {
    for (const line of snapshotLines(repo, o.refsSnapshot)) {
      const start = line[0] === "+" ? 1 : 0;
      const end = start + repo.algo.hexsz;
      const oid = line.slice(start, end);
      if (!isOid(oid, repo.algo)) throw fatal(`could not parse line: ${line}`);
      if (line.length > end) throw fatal(`malformed line: ${line}`);
      const commit = repo.peelTo(oid, "commit");
      if (!commit) continue;
      tips.push(commit);
      if (start > 0) preferred.add(commit);
    }
  } else {
    for (const { oid } of refRoots(repo)) {
      const commit = repo.peelTo(oid, "commit");
      if (commit) tips.push(commit);
    }
  }
  const candidates: Oid[] = [];
  // Not all that a remote has promised is here, so what leads to it has no bitmap.
  const promised = repo.partial ? promisedObjects(repo) : null;
  for (const c of walkCommits(repo, { include: tips })) if (own.find(c.oid) >= 0 && !promised?.has(c.oid)) candidates.push(c.oid);

  const previous = openBitmaps(repo);
  const hash = (bit: number): number => {
    const old = previous?.source.find(source.oid(bit)) ?? -1;
    return old < 0 ? 0 : previous!.nameHash(old);
  };
  try {
    return buildBitmaps(repo, {
      source,
      checksum,
      first,
      candidates,
      previous,
      ...(o.refsSnapshot ? { preferred } : {}),
      hash: o.hashCache && config.bool("pack.writebitmaphashcache", true) ? hash : null,
      lookupTable: config.bool("pack.writebitmaplookuptable", false),
      progress: o.progress,
    });
  } catch (e) {
    if (!(e instanceof NotClosed)) throw e;
    ctx.warning(`Failed to write bitmap index. Packfile doesn't have full closure (object ${e.oid} is missing)`);
    ctx.error("could not write multi-pack bitmap");
    return null;
  }
}
