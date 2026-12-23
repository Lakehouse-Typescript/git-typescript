import { adler32, CLEN_ORDER, DIST_BASE, DIST_EXTRA, fixed, Huffman, InflateError, LEN_BASE, LEN_EXTRA } from "./inflate.js";

const HISTORY = 32768;
const enum State {
  Head,
  Block,
  Lengths,
  Stored,
  Codes,
  Trailer,
  Done,
}

/**
 * Inflate a zlib stream whose input arrives in pieces. Unlike the one-shot
 * functions it notices the end of the stream as soon as its last byte is in.
 */
export class StreamInflate {
  done = false;
  /** Bytes handed to `emit` so far. */
  total = 0;

  /** After an error: input used up to the broken place, roughly. */
  usedAtError = 0;

  private state = State.Head;
  private last = false;
  private hold = 0;
  private bits = 0;
  private stored = 0;
  private adler = 1;
  private readonly out = new Uint8Array(HISTORY * 3 + 512);
  private at = 0;
  private emitted = 0;
  private rest = new Uint8Array(0);
  private lens: Huffman | null = null;
  private dists: Huffman | null = null;
  private readonly ownLens = new Huffman(9, 288);
  private readonly ownDists = new Huffman(7, 32);

  constructor(private readonly emit: (data: Uint8Array) => void) {}

  /** Take input; returns how much of it belongs to the stream. */
  push(chunk: Uint8Array): number {
    let input = chunk;
    const before = this.rest.length;
    if (before > 0) {
      input = new Uint8Array(before + chunk.length);
      input.set(this.rest);
      input.set(chunk, before);
    }
    this.usedAtError = 0;
    let used: number;
    try {
      used = this.run(input);
    } catch (e) {
      this.usedAtError = Math.max(0, this.usedAtError - before);
      throw e;
    }
    this.flush();
    this.rest = this.done ? new Uint8Array(0) : input.slice(used);
    return this.done ? used - before : chunk.length;
  }

  private flush(): void {
    if (this.at > this.emitted) {
      const part = this.out.slice(this.emitted, this.at);
      this.adler = adler32(part, this.adler);
      this.total += part.length;
      this.emit(part);
    }
    if (this.at > HISTORY) {
      this.out.copyWithin(0, this.at - HISTORY, this.at);
      this.at = HISTORY;
    }
    this.emitted = this.at;
  }

  /** Decode as far as whole symbols go; returns the bytes used up. */
  private run(b: Uint8Array): number {
    const n = b.length;
    let ip = 0;
    let hold = this.hold;
    let nb = this.bits;
    const save = (): number => {
      this.hold = hold;
      this.bits = nb;
      return ip;
    };
    for (;;) {
      switch (this.state) {
        case State.Head: {
          if (n - ip < 2) return save();
          this.usedAtError = ip + 2;
          if ((b[ip]! & 15) !== 8 || ((b[ip]! << 8) | b[ip + 1]!) % 31 !== 0) throw new InflateError("incorrect header check");
          if (b[ip + 1]! & 32) throw new InflateError("need dictionary");
          ip += 2;
          this.state = State.Block;
          break;
        }
        case State.Block: {
          this.usedAtError = ip;
          if (this.last) {
            ip -= nb >> 3;
            hold = nb = 0;
            this.state = State.Trailer;
            break;
          }
          while (nb < 3) {
            if (ip >= n) return save();
            hold |= b[ip++]! << nb;
            nb += 8;
          }
          const type = (hold >> 1) & 3;
          if (type === 3) throw new InflateError("invalid block type");
          if (type === 0) {
            const skip = ip - ((nb - 3) >> 3);
            if (skip + 4 > n) {
              // Whole bytes go back so that the next try starts from the same bits.
              return save();
            }
            this.last = (hold & 1) === 1;
            ip = skip;
            hold = nb = 0;
            this.stored = b[ip]! | (b[ip + 1]! << 8);
            if (((b[ip + 2]! | (b[ip + 3]! << 8)) ^ 0xffff) !== this.stored) throw new InflateError("invalid stored block lengths");
            ip += 4;
            this.state = State.Stored;
            break;
          }
          this.last = (hold & 1) === 1;
          hold >>>= 3;
          nb -= 3;
          if (type === 1) {
            [this.lens, this.dists] = fixed();
            this.state = State.Codes;
          } else this.state = State.Lengths;
          break;
        }
        case State.Stored: {
          while (this.stored > 0) {
            if (ip >= n) return save();
            if (this.at >= this.out.length) this.flush();
            const len = Math.min(this.stored, n - ip, this.out.length - this.at);
            this.out.set(b.subarray(ip, ip + len), this.at);
            this.at += len;
            ip += len;
            this.stored -= len;
          }
          this.state = State.Block;
          break;
        }
        case State.Lengths: {
          const r = this.tables(b, ip, hold, nb);
          if (!r) return save();
          [ip, hold, nb] = r;
          this.state = State.Codes;
          break;
        }
        case State.Codes: {
          const lt = this.lens!;
          const dt = this.dists!;
          const { out } = this;
          let op = this.at;
          let ended = false;
          for (;;) {
            if (op + 258 > out.length) {
              this.at = op;
              this.flush();
              op = this.at;
            }
            while (nb < 15 && ip < n) {
              hold |= b[ip++]! << nb;
              nb += 8;
            }
            const h0 = hold;
            const n0 = nb;
            const i0 = ip;
            const e = lookup(lt, hold, nb);
            if (e < 0) break;
            hold >>>= e & 15;
            nb -= e & 15;
            let sym = e >> 4;
            if (sym < 256) {
              out[op++] = sym;
              continue;
            }
            if (sym === 256) {
              ended = true;
              break;
            }
            sym -= 257;
            if (sym >= 29) throw new InflateError("invalid literal/length code");
            const le = LEN_EXTRA[sym]!;
            while (nb < le && ip < n) {
              hold |= b[ip++]! << nb;
              nb += 8;
            }
            const len = LEN_BASE[sym]! + (hold & ((1 << le) - 1));
            hold >>>= le;
            nb -= le;
            while (nb >= 0 && nb < 15 && ip < n) {
              hold |= b[ip++]! << nb;
              nb += 8;
            }
            const d = nb < 0 ? -1 : lookup(dt, hold, nb);
            if (d < 0) {
              hold = h0;
              nb = n0;
              ip = i0;
              break;
            }
            hold >>>= d & 15;
            nb -= d & 15;
            const ds = d >> 4;
            if (ds >= 30) throw new InflateError("invalid distance code");
            const de = DIST_EXTRA[ds]!;
            while (nb < de && ip < n) {
              hold |= b[ip++]! << nb;
              nb += 8;
            }
            if (nb < de) {
              hold = h0;
              nb = n0;
              ip = i0;
              break;
            }
            const dist = DIST_BASE[ds]! + (hold & ((1 << de) - 1));
            hold >>>= de;
            nb -= de;
            if (dist > op) throw new InflateError("invalid distance too far back");
            if (dist >= len) {
              out.copyWithin(op, op - dist, op - dist + len);
              op += len;
            } else for (let k = 0; k < len; k++, op++) out[op] = out[op - dist]!;
          }
          this.at = op;
          if (!ended) return save();
          this.state = State.Block;
          break;
        }
        case State.Trailer: {
          if (n - ip < 4) return save();
          this.flush();
          this.usedAtError = ip + 4;
          const want = ((b[ip]! << 24) | (b[ip + 1]! << 16) | (b[ip + 2]! << 8) | b[ip + 3]!) >>> 0;
          if (want !== this.adler) throw new InflateError("incorrect data check");
          ip += 4;
          this.state = State.Done;
          this.done = true;
          return save();
        }
        case State.Done:
          return save();
      }
    }
  }

  /** Read the code tables of a dynamic block, or null when they are not all here yet. */
  private tables(b: Uint8Array, ip: number, hold: number, nb: number): [number, number, number] | null {
    const n = b.length;
    let short = false;
    const bits = (want: number): number => {
      while (nb < want) {
        if (ip >= n) {
          short = true;
          return 0;
        }
        hold |= b[ip++]! << nb;
        nb += 8;
      }
      const v = hold & ((1 << want) - 1);
      hold >>>= want;
      nb -= want;
      return v;
    };
    const nlen = bits(5) + 257;
    const ndist = bits(5) + 1;
    const ncode = bits(4) + 4;
    if (short) return null;
    if (nlen > 286 || ndist > 30) throw new InflateError("too many length or distance symbols");
    const lengths = new Uint8Array(320);
    for (let i = 0; i < ncode; i++) lengths[CLEN_ORDER[i]!] = bits(3);
    if (short) return null;
    const codes = new Huffman(7, 19);
    if (codes.build(lengths, 0, 19) !== 0) throw new InflateError("invalid code lengths set");
    let i = 0;
    while (i < nlen + ndist) {
      while (nb < 7 && ip < n) {
        hold |= b[ip++]! << nb;
        nb += 8;
      }
      const e = lookup(codes, hold, nb);
      if (e < 0) return null;
      hold >>>= e & 15;
      nb -= e & 15;
      const sym = e >> 4;
      if (sym < 16) {
        lengths[i++] = sym;
        continue;
      }
      if (sym === 16 && i === 0) throw new InflateError("invalid bit length repeat");
      const prev = sym === 16 ? lengths[i - 1]! : 0;
      let rep = sym === 16 ? 3 + bits(2) : sym === 17 ? 3 + bits(3) : 11 + bits(7);
      if (short) return null;
      if (i + rep > nlen + ndist) throw new InflateError("invalid bit length repeat");
      while (rep--) lengths[i++] = prev;
    }
    if (lengths[256] === 0) throw new InflateError("invalid code -- missing end-of-block");
    const { ownLens, ownDists } = this;
    const a = ownLens.build(lengths, 0, nlen);
    if (a !== 0 && (a < 0 || nlen !== ownLens.count[0]! + ownLens.count[1]!)) throw new InflateError("invalid literal/lengths set");
    const c = ownDists.build(lengths, nlen, ndist);
    if (c !== 0 && (c < 0 || ndist !== ownDists.count[0]! + ownDists.count[1]!)) throw new InflateError("invalid distances set");
    this.lens = ownLens;
    this.dists = ownDists;
    return [ip, hold, nb];
  }
}

/** Symbol and code length of the next code, as `symbol << 4 | length`, or -1 when more bits are needed. */
function lookup(h: Huffman, hold: number, nb: number): number {
  const e = h.table[hold & ((1 << h.bits) - 1)]!;
  if (e !== 0) return (e & 15) <= nb ? e : -1;
  let code = 0;
  let first = 0;
  let index = 0;
  for (let len = 1; len <= 15; len++) {
    if (len > nb) return -1;
    code |= (hold >>> (len - 1)) & 1;
    const c = h.count[len]!;
    if (code - c < first) return (h.symbol[index + (code - first)]! << 4) | len;
    index += c;
    first = (first + c) << 1;
    code <<= 1;
  }
  throw new InflateError("invalid code");
}
