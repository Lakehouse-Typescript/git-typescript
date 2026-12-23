import { Bits } from "../bitmap/bits.js";
import type { PackedSource, PackSpan } from "../bitmap/source.js";
import type { Oid } from "../objects/hash.js";
import { OBJ_OFS_DELTA, OBJ_REF_DELTA, type Pack } from "../objects/pack.js";
import { fromHex } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { entryHeader, offsetBytes } from "./entry.js";
import type { PackOutput } from "./write.js";

const CHUNK = 1 << 20;

/**
 * Objects that go into a pack exactly as a pack of ours has them. What is copied
 * comes first in the new pack, so deltas may only refer to objects copied before.
 */
export class VerbatimCopy {
  readonly bits = new Bits();
  count = 0;
  /** Number of packs that objects are copied from. */
  packs = 0;
  /** Where each object was written. */
  private readonly at = new Map<number, number>();
  private readonly spans: PackSpan[] = [];

  /** Take what can be copied out of `wanted`. */
  constructor(
    private readonly source: PackedSource,
    wanted: Bits,
    spans: readonly PackSpan[],
  ) {
    for (const s of spans) {
      const before = this.count;
      for (let bit = s.first; bit < s.first + s.count; bit++) if (wanted.has(bit) && this.selfContained(s.pack, bit)) this.take(bit);
      if (this.count === before) continue;
      this.packs++;
      this.spans.push(s);
    }
  }
  private take(bit: number): void {
    this.bits.set(bit);
    this.count++;
  }

  /** Whether an object is whole, or its base comes along. */
  private selfContained(pack: Pack, bit: number): boolean {
    const base = this.baseOf(pack, this.source.place(bit).offset);
    return base === null || (base >= 0 && this.bits.has(base));
  }
  /** The bit of what a delta refers to: null for whole objects, -1 when that is not copied from this pack. */
  private baseOf(pack: Pack, offset: number): number | null {
    const e = pack.entry(offset);
    if (e.code !== OBJ_OFS_DELTA && e.code !== OBJ_REF_DELTA) return null;
    const oid = e.baseOid ?? pack.oidAt(e.baseOffset!);
    const base = oid === null ? -1 : this.source.find(oid);
    if (base < 0) return -1;
    const at = this.source.place(base);
    return at.pack === pack && (e.baseOffset === undefined || at.offset === e.baseOffset) ? base : -1;
  }

  /** Where an object is in the new pack, or -1. */
  offsetOf(oid: Oid): number {
    return this.at.get(this.source.find(oid)) ?? -1;
  }
  has(oid: Oid): boolean {
    const bit = this.source.find(oid);
    return bit >= 0 && this.bits.has(bit);
  }

  /** Write them all. */
  *write(out: PackOutput, o: { ofsDelta?: boolean }): Generator<number> {
    let done = 0;
    for (const { pack, first, count } of this.spans) {
      // Entries that stay as they are and follow each other are copied together.
      let from = 0;
      let to = 0;
      const flush = function* (): Generator<number> {
        for (let at = from; at < to; at += CHUNK) {
          out.write(pack.file.slice(at, Math.min(CHUNK, to - at)));
          yield done;
        }
        from = to = 0;
      };
      for (let bit = first; bit < first + count; bit++) {
        if (!this.bits.has(bit)) continue;
        const { offset } = this.source.place(bit);
        const end = pack.endOf(offset);
        if (!pack.crcMatches(offset, pack.file.slice(offset, end - offset))) throw fatal(`packed object ${this.source.oid(bit)} (stored in ${pack.packPath}) is corrupt`, "OBJECT_CORRUPT");
        const now = out.size + to - from;
        this.at.set(bit, now);
        const e = pack.entry(offset);
        if (e.baseOffset === undefined || (o.ofsDelta && this.at.get(this.source.find(pack.oidAt(e.baseOffset)!))! - now === e.baseOffset - offset)) {
          if (to !== offset) {
            yield* flush();
            from = offset;
          }
          to = end;
        } else {
          yield* flush();
          const base = this.source.find(pack.oidAt(e.baseOffset)!);
          out.write(entryHeader(o.ofsDelta ? OBJ_OFS_DELTA : OBJ_REF_DELTA, e.size));
          out.write(o.ofsDelta ? offsetBytes(now - this.at.get(base)!) : fromHex(this.source.oid(base)));
          out.write(pack.file.slice(e.dataAt, end - e.dataAt));
        }
        if ((++done & 255) === 0) yield done;
      }
      yield* flush();
    }
  }
}
