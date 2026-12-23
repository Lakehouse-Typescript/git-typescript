/** Set of tree entries, each an object id and what the entry says it is, looked up without making strings of them. */
export class EntrySet {
  private slots = new Int32Array(1 << 10);
  private ids: Uint8Array;
  private readonly stride: number;
  private count = 0;

  constructor(private readonly rawsz: number) {
    this.stride = rawsz + 1;
    this.ids = new Uint8Array(this.stride << 9);
  }

  has(b: Uint8Array, at: number, kind: number): boolean {
    return this.slots[this.find(b, at, kind)] !== 0;
  }

  add(b: Uint8Array, at: number, kind: number): void {
    const slot = this.find(b, at, kind);
    if (this.slots[slot] !== 0) return;
    const { rawsz, stride } = this;
    const to = this.count * stride;
    if (to === this.ids.length) this.grow();
    const { ids } = this;
    for (let i = 0; i < rawsz; i++) ids[to + i] = b[at + i]!;
    ids[to + rawsz] = kind;
    this.slots[this.find(b, at, kind)] = ++this.count;
  }

  /** The slot of an entry, or the free one where it belongs. Ids are random enough to do without hashing. */
  private find(b: Uint8Array, at: number, kind: number): number {
    const { slots, ids, rawsz, stride } = this;
    const mask = slots.length - 1;
    for (let slot = (b[at]! | (b[at + 1]! << 8) | (b[at + 2]! << 16) | (b[at + 3]! << 24)) & mask; ; slot = (slot + 1) & mask) {
      const n = slots[slot]!;
      if (n === 0) return slot;
      const from = (n - 1) * stride;
      if (ids[from + rawsz] !== kind) continue;
      let i = 0;
      while (i < rawsz && ids[from + i] === b[at + i]) i++;
      if (i === rawsz) return slot;
    }
  }

  private grow(): void {
    const { ids, stride, count, rawsz } = this;
    this.ids = new Uint8Array(ids.length * 2);
    this.ids.set(ids);
    this.slots = new Int32Array(this.slots.length * 2);
    for (let n = 0; n < count; n++) this.slots[this.find(ids, n * stride, ids[n * stride + rawsz]!)] = n + 1;
  }
}
