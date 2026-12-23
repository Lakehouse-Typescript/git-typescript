/** Sets of characters, and how to look for them in byte strings with JavaScript's regular expressions. */

type Range = readonly [from: number, to: number];

const LAST = 0x10ffff;
/** Halves of surrogate pairs are no characters. */
const HALVES: Range = [0xd800, 0xdfff];

export class CharSet {
  /** Sorted, without overlap and with gaps between them. */
  readonly ranges: readonly Range[];

  constructor(ranges: Iterable<Range>) {
    const out: [number, number][] = [];
    for (const [from, to] of [...ranges].sort((a, b) => a[0] - b[0])) {
      const last = out[out.length - 1];
      if (last && from <= last[1] + 1) last[1] = Math.max(last[1], to);
      else out.push([from, to]);
    }
    this.ranges = out;
  }

  static of(chars: string): CharSet {
    return new CharSet(Array.from(chars, (c): Range => [c.codePointAt(0)!, c.codePointAt(0)!]));
  }

  private static readonly known = new Map<string, CharSet>();
  /** Everything that a pattern for one character takes, such as "\p{L}". */
  static matching(pattern: string, last = LAST): CharSet {
    const key = `${last} ${pattern}`;
    let set = CharSet.known.get(key);
    if (set) return set;
    const re = new RegExp(pattern, "u");
    const ranges: Range[] = [];
    let from = -1;
    for (let c = 0; c <= last + 1; c++) {
      // Nothing is assigned between these two but private characters.
      if (c === 0x40000 && last === LAST) {
        if (from >= 0) ranges.push([from, c - 1]);
        from = -1;
        c = 0xe0000;
      }
      const has = c <= last && !(c >= HALVES[0] && c <= HALVES[1]) && re.test(String.fromCodePoint(c));
      if (has && from < 0) from = c;
      else if (!has && from >= 0) {
        ranges.push([from, c - 1]);
        from = -1;
      }
    }
    set = new CharSet(ranges);
    CharSet.known.set(key, set);
    return set;
  }

  has(c: number): boolean {
    return this.ranges.some(([from, to]) => from <= c && c <= to);
  }

  plus(...others: readonly CharSet[]): CharSet {
    return others.length ? new CharSet([this, ...others].flatMap((s) => s.ranges)) : this;
  }

  /** What is not in the set, up to a last character. */
  except(last = LAST): CharSet {
    const out: Range[] = [];
    let at = 0;
    for (const [from, to] of this.ranges) {
      if (from > at) out.push([at, Math.min(from - 1, last)]);
      at = to + 1;
    }
    if (at <= last) out.push([at, last]);
    return new CharSet(out.filter(([from, to]) => from <= to));
  }
  without(other: CharSet): CharSet {
    return this.except().plus(other).except();
  }

  /** The set with the other case of its letters. */
  folded(utf8: boolean): CharSet {
    const wide = utf8 && this.ranges.some(([, to]) => to >= 0x80);
    const extra: Range[] = [];
    for (const [a, b] of wide ? casePairs() : ASCII_PAIRS) {
      if (this.has(a)) extra.push([b, b]);
      if (this.has(b)) extra.push([a, a]);
    }
    return extra.length ? new CharSet([...this.ranges, ...extra]) : this;
  }

  /** A pattern that takes one character of the set: a byte, or a sequence of them in UTF-8. */
  source(utf8: boolean): string {
    if (!this.ranges.length) return "[]";
    if (!utf8) return oneByte(this.cut(0, 0xff));
    const parts: string[] = [];
    const plain = this.cut(0, 0x7f);
    if (plain.length) parts.push(oneByte(plain));
    const two = this.cut(0x80, 0x7ff);
    if (two.length) parts.push(sequences(two, 1, 0xc0));
    const three = [...this.cut(0x800, HALVES[0] - 1), ...this.cut(HALVES[1] + 1, 0xffff)];
    if (three.length) parts.push(sequences(three, 2, 0xe0));
    const four = this.cut(0x10000, LAST);
    if (four.length) parts.push(sequences(four, 3, 0xf0));
    return parts.length === 1 && plain.length ? parts[0]! : `(?:${parts.join("|")})`;
  }
  private cut(from: number, to: number): Range[] {
    return this.ranges.filter((r) => r[0] <= to && r[1] >= from).map((r) => [Math.max(r[0], from), Math.min(r[1], to)]);
  }
}

const ASCII_PAIRS: readonly Range[] = Array.from({ length: 26 }, (_, i): Range => [65 + i, 97 + i]);

let pairs: Range[] | null = null;
/** Characters that differ only in case. */
function casePairs(): readonly Range[] {
  if (pairs) return pairs;
  pairs = [];
  for (let c = 0; c < 0x20000; c++) {
    if (c === HALVES[0]) c = HALVES[1] + 1;
    const s = String.fromCodePoint(c);
    for (const other of [s.toLowerCase(), s.toUpperCase()]) {
      const o = other.codePointAt(0)!;
      if (o !== c && other.length === (o > 0xffff ? 2 : 1)) pairs.push([c, o]);
    }
  }
  return pairs;
}

const byte = (b: number): string => `\\x${b.toString(16).padStart(2, "0")}`;
/** Letters and digits stand for themselves, which engines like better. */
const literal = (b: number): string => (/[A-Za-z0-9_ ]/.test(String.fromCharCode(b)) ? String.fromCharCode(b) : byte(b));

function oneByte(ranges: readonly Range[]): string {
  if (ranges.length === 1 && ranges[0]![0] === ranges[0]![1]) return literal(ranges[0]![0]);
  return `[${ranges.map(([from, to]) => (from === to ? literal(from) : `${literal(from)}${to > from + 1 ? "-" : ""}${literal(to)}`)).join("")}]`;
}

const CONTINUES = "[\\x80-\\xbf]";

/** Characters of `more` + 1 bytes; `lead` is what marks the first of them. */
function sequences(ranges: readonly Range[], more: number, lead: number): string {
  if (more === 0) return oneByte(ranges.map(([from, to]) => [lead + from, lead + to]));
  const size = 64 ** more;
  // First bytes, by what may follow them.
  const byTail = new Map<string, Range[]>();
  const add = (from: number, to: number, tail: string): void => {
    const list = byTail.get(tail);
    if (list) list.push([lead + from, lead + to]);
    else byTail.set(tail, [[lead + from, lead + to]]);
  };
  const open = new Map<number, Range[]>();
  for (const [from, to] of ranges) {
    const first = Math.floor(from / size);
    const last = Math.floor(to / size);
    const whole = [from % size ? first + 1 : first, (to + 1) % size ? last - 1 : last] as const;
    if (whole[0] <= whole[1]) add(whole[0], whole[1], CONTINUES + (more > 1 ? `{${more}}` : ""));
    for (const b of new Set([first, last])) {
      if (b >= whole[0] && b <= whole[1]) continue;
      const part: Range = [Math.max(from, b * size) - b * size, Math.min(to, (b + 1) * size - 1) - b * size];
      const list = open.get(b);
      if (list) list.push(part);
      else open.set(b, [part]);
    }
  }
  for (const [b, list] of open) add(b, b, sequences(list, more - 1, 0x80));
  const parts = [...byTail].map(([tail, leads]) => oneByte(new CharSet(leads).ranges) + tail);
  return parts.length === 1 ? parts[0]! : `(?:${parts.join("|")})`;
}

/** The character at a place of a byte string and how many bytes it takes; a byte on its own where that is not UTF-8. */
export function charAt(s: string, i: number, utf8: boolean): { code: number; size: number } {
  const a = s.charCodeAt(i);
  if (!utf8 || a < 0xc2 || a > 0xf4) return { code: a, size: 1 };
  const more = a < 0xe0 ? 1 : a < 0xf0 ? 2 : 3;
  let code = a & (0x3f >> more);
  for (let k = 1; k <= more; k++) {
    const b = s.charCodeAt(i + k);
    if ((b & 0xc0) !== 0x80) return { code: a, size: 1 };
    code = (code << 6) | (b & 0x3f);
  }
  const least = [0x80, 0x800, 0x10000][more - 1]!;
  return code < least || code > LAST || (code >= HALVES[0] && code <= HALVES[1]) ? { code: a, size: 1 } : { code, size: more + 1 };
}
