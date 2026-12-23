import type { ObjectType, Oid } from "../objects/hash.js";
import type { MultiPackIndex } from "../objects/midx.js";
import type { Pack } from "../objects/pack.js";
import type { BStr } from "../util/bytes.js";
import { u32 } from "../util/bytes.js";
import { chunkOf } from "../util/chunks.js";

/** The objects that the bits of a bitmap stand for. */
export interface BitSource {
  /** How many bits there are. */
  readonly count: number;
  /** Checksum of the pack or index. */
  readonly checksum: Oid;
  oid(bit: number): Oid;
  type(bit: number): ObjectType;
  /** The bit of an object, or -1. */
  find(oid: Oid): number;
  /** Bits come in pack order, rows in the order of names. */
  row(bit: number): number;
  bitOfRow(row: number): number;
}

/** One that also knows where the objects are stored. */
export interface PackedSource extends BitSource {
  /** Packs with the bits their objects have, in the order of the bits. */
  readonly spans: readonly PackSpan[];
  place(bit: number): { pack: Pack; offset: number };
}
export interface PackSpan {
  pack: Pack;
  first: number;
  count: number;
}

const inverse = (order: Uint32Array): Uint32Array => {
  const out = new Uint32Array(order.length);
  order.forEach((row, bit) => (out[row] = bit));
  return out;
};

export class PackSource implements PackedSource {
  readonly count: number;
  readonly spans: PackSpan[];
  private readonly offsets: Float64Array;
  private readonly rows: Uint32Array;
  private bits: Uint32Array | null = null;

  constructor(readonly pack: Pack) {
    this.count = pack.count;
    const { offsets, positions } = pack.order();
    this.offsets = offsets;
    this.rows = positions;
    this.spans = [{ pack, first: 0, count: this.count }];
  }
  get checksum(): Oid {
    return this.pack.checksum();
  }
  oid(bit: number): Oid {
    return this.pack.index.oidAt(this.rows[bit]!);
  }
  type(bit: number): ObjectType {
    return this.pack.typeOf(this.offsets[bit]!);
  }
  find(oid: Oid): number {
    const row = this.pack.index.find(oid);
    return row < 0 ? -1 : this.bitOfRow(row);
  }
  row(bit: number): number {
    return this.rows[bit]!;
  }
  bitOfRow(row: number): number {
    return (this.bits ??= inverse(this.rows))[row]!;
  }
  place(bit: number): { pack: Pack; offset: number } {
    return { pack: this.pack, offset: this.offsets[bit]! };
  }
}

/** The objects of an index over many packs; those of a lower layer come before those above it. */
export class MidxSource implements PackedSource {
  readonly count: number;
  readonly spans: PackSpan[] = [];
  private readonly layers: { midx: MultiPackIndex; first: number; rows: Uint32Array; bits: Uint32Array | null; packs: Pack[] }[];

  /** `order` gives the bits of a layer where the file has none, `find` the pack of a name. */
  constructor(
    readonly midx: MultiPackIndex,
    find: (index: BStr) => Pack,
    order: (layer: MultiPackIndex) => Uint32Array | null = storedOrder,
  ) {
    this.count = midx.total;
    this.layers = midx.layers().map((m) => {
      const rows = order(m);
      if (!rows) throw new MissingOrder(m);
      return { midx: m, first: m.below, rows, bits: null, packs: m.packs.map(find) };
    });
    for (const l of this.layers) this.addSpans(l);
  }
  private addSpans(l: { midx: MultiPackIndex; first: number; rows: Uint32Array; packs: Pack[] }): void {
    const counts = new Map<number, PackSpan>();
    const table = chunkOf(l.midx.chunks, "BTMP");
    if (table && table.size === l.packs.length * 8) {
      const b = l.midx.file.slice(table.at, table.size);
      l.packs.forEach((pack, i) => counts.set(i, { pack, first: u32(b, i * 8), count: u32(b, i * 8 + 4) }));
    } else {
      l.rows.forEach((row, i) => {
        const { pack } = l.midx.entryAt(row);
        const span = counts.get(pack);
        if (span) span.count++;
        else counts.set(pack, { pack: l.packs[pack]!, first: l.first + i, count: 1 });
      });
    }
    this.spans.push(...[...counts.values()].filter((s) => s.count > 0).sort((a, b) => a.first - b.first));
  }

  get checksum(): Oid {
    return this.midx.checksum;
  }
  private at(n: number): (typeof this.layers)[number] {
    let i = this.layers.length - 1;
    while (this.layers[i]!.first > n) i--;
    return this.layers[i]!;
  }
  private entry(bit: number): { pack: Pack; offset: number } {
    const l = this.at(bit);
    const { pack, offset } = l.midx.entryAt(l.rows[bit - l.first]!);
    return { pack: l.packs[pack]!, offset };
  }
  oid(bit: number): Oid {
    const l = this.at(bit);
    return l.midx.oidAt(l.rows[bit - l.first]!);
  }
  type(bit: number): ObjectType {
    const { pack, offset } = this.entry(bit);
    return pack.typeOf(offset);
  }
  find(oid: Oid): number {
    const hit = this.midx.find(oid);
    return hit ? this.bitOfRow(hit.layer.below + hit.i) : -1;
  }
  row(bit: number): number {
    const l = this.at(bit);
    return l.first + l.rows[bit - l.first]!;
  }
  bitOfRow(row: number): number {
    const l = this.at(row);
    return l.first + (l.bits ??= inverse(l.rows))[row - l.first]!;
  }
  place(bit: number): { pack: Pack; offset: number } {
    return this.entry(bit);
  }
}

/** An index that does not say in which order its bits are. */
export class MissingOrder extends Error {
  constructor(readonly midx: MultiPackIndex) {
    super(`no bit order in ${midx.path}`);
  }
}

/** The rows of one layer in the order of its bits, as the index has them. */
export function storedOrder(midx: MultiPackIndex): Uint32Array | null {
  const c = chunkOf(midx.chunks, "RIDX");
  if (!c || c.size !== midx.count * 4) return null;
  const b = midx.file.slice(c.at, c.size);
  const out = new Uint32Array(midx.count);
  for (let i = 0; i < out.length; i++) out[i] = u32(b, i * 4) - midx.below;
  return out;
}
