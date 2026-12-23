/** A set of small numbers that grows as needed. */
export class Bits {
  words: Uint32Array;

  constructor(size = 0) {
    this.words = new Uint32Array(Bits.wordsFor(size));
  }
  /** Always an even number, since the files work in words of 64 bits. */
  private static wordsFor(size: number): number {
    return Math.ceil(size / 64) * 2;
  }
  private grow(words: number): void {
    if (words <= this.words.length) return;
    const next = new Uint32Array(Math.max(words, this.words.length * 2) + (words & 1));
    next.set(this.words);
    this.words = next;
  }

  has(i: number): boolean {
    return ((this.words[i >>> 5] ?? 0) & (1 << (i & 31))) !== 0;
  }
  set(i: number): void {
    const w = i >>> 5;
    if (w >= this.words.length) this.grow(w + 1);
    this.words[w]! |= 1 << (i & 31);
  }
  unset(i: number): void {
    const w = i >>> 5;
    if (w < this.words.length) this.words[w]! &= ~(1 << (i & 31));
  }
  /** Add the numbers from `from` up to, but not including, `to`. */
  setRange(from: number, to: number): void {
    if (from >= to) return;
    this.grow(Bits.wordsFor(to));
    const { words } = this;
    const [first, last] = [from >>> 5, (to - 1) >>> 5];
    const low = -1 << (from & 31);
    const high = -1 >>> (31 - ((to - 1) & 31));
    if (first === last) {
      words[first]! |= low & high;
      return;
    }
    words[first]! |= low;
    words.fill(0xffffffff, first + 1, last);
    words[last]! |= high;
  }

  clone(): Bits {
    const out = new Bits();
    out.words = this.words.slice();
    return out;
  }
  or(o: Bits): this {
    this.grow(o.words.length);
    const { words } = this;
    for (let i = 0; i < o.words.length; i++) words[i]! |= o.words[i]!;
    return this;
  }
  and(o: Bits): this {
    const { words } = this;
    for (let i = 0; i < words.length; i++) words[i]! &= o.words[i] ?? 0;
    return this;
  }
  andNot(o: Bits): this {
    const { words } = this;
    const n = Math.min(words.length, o.words.length);
    for (let i = 0; i < n; i++) words[i]! &= ~o.words[i]!;
    return this;
  }
  xor(o: Bits): this {
    this.grow(o.words.length);
    const { words } = this;
    for (let i = 0; i < o.words.length; i++) words[i]! ^= o.words[i]!;
    return this;
  }

  /** The highest one, or -1. */
  last(): number {
    for (let i = this.words.length - 1; i >= 0; i--) if (this.words[i] !== 0) return i * 32 + 31 - Math.clz32(this.words[i]!);
    return -1;
  }
  /** Size in bits, up to the last 64 with something in them. */
  span(): number {
    return Math.ceil((this.last() + 1) / 64) * 64;
  }
  isEmpty(): boolean {
    return this.words.every((w) => w === 0);
  }
  equals(o: Bits): boolean {
    return this.within(o) && o.within(this);
  }
  /** Whether all of it is in `o`, too. */
  within(o: Bits): boolean {
    const { words } = this;
    for (let i = 0; i < words.length; i++) if ((words[i]! & ~(o.words[i] ?? 0)) !== 0) return false;
    return true;
  }
  overlaps(o: Bits): boolean {
    const n = Math.min(this.words.length, o.words.length);
    for (let i = 0; i < n; i++) if ((this.words[i]! & o.words[i]!) !== 0) return true;
    return false;
  }
  /** How many there are, or how many are in `o`, too. */
  count(o?: Bits): number {
    let n = 0;
    for (let i = 0; i < this.words.length; i++) {
      const w = o ? this.words[i]! & (o.words[i] ?? 0) : this.words[i]!;
      if (w !== 0) n += popcount(w);
    }
    return n;
  }
  *[Symbol.iterator](): Generator<number> {
    for (let i = 0; i < this.words.length; i++) {
      let w = this.words[i]!;
      while (w !== 0) {
        const low = w & -w;
        yield i * 32 + (31 - Math.clz32(low));
        w ^= low;
      }
    }
  }
}

function popcount(v: number): number {
  let w = v - ((v >>> 1) & 0x55555555);
  w = (w & 0x33333333) + ((w >>> 2) & 0x33333333);
  return Math.imul((w + (w >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24;
}
