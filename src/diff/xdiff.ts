import { isSpaceCode, type BStr } from "../util/bytes.js";

/** Line differences between two texts, chosen the way git chooses among equally short answers. */

export type DiffAlgorithm = "myers" | "minimal" | "patience" | "histogram";

export interface Whitespace {
  /** -w */
  all?: boolean;
  /** -b */
  change?: boolean;
  /** --ignore-space-at-eol */
  atEol?: boolean;
  /** --ignore-cr-at-eol */
  crAtEol?: boolean;
}

export interface XdiffOptions extends Whitespace {
  algorithm?: DiffAlgorithm;
  /** Slide hunks to nicer places; on by default. */
  indentHeuristic?: boolean;
  /** Lines starting with one of these never move (patience only). */
  anchors?: readonly BStr[];
}

/** `aLen` lines at `a` were replaced by `bLen` lines at `b`. Zero-based. */
export interface Change {
  a: number;
  aLen: number;
  b: number;
  bLen: number;
}

/** What a line compares as under the given whitespace rules. */
export function lineKey(line: BStr, ws: Whitespace): BStr {
  if (ws.all) return line.replace(/[\t\n\r ]+/g, "");
  if (ws.change) return line.replace(/[\t\n\r ]+$/, "").replace(/[\t\n\r ]+/g, " ");
  if (ws.atEol) return line.replace(/[\t\n\r ]+$/, "");
  return ws.crAtEol ? line.replace(/\r?\n$/, "") : line;
}

const plain = (ws: Whitespace): boolean => !ws.all && !ws.change && !ws.atEol && !ws.crAtEol;

/** Number the distinct lines of both sides. */
function classify(a: readonly BStr[], b: readonly BStr[], ws: Whitespace): { ha: Int32Array; hb: Int32Array; classes: number } {
  const ids = new Map<BStr, number>();
  const number = (l: readonly BStr[]): Int32Array => {
    const out = new Int32Array(l.length);
    const same = plain(ws);
    for (let i = 0; i < l.length; i++) {
      const k = same ? l[i]! : lineKey(l[i]!, ws);
      let id = ids.get(k);
      if (id === undefined) ids.set(k, (id = ids.size));
      out[i] = id;
    }
    return out;
  };
  const ha = number(a);
  const hb = number(b);
  return { ha, hb, classes: ids.size };
}

/** A power of two near the square root, cheap to compute and good enough for limits. */
function roughSqrt(n: number): number {
  let i = 1;
  for (; n > 0; n >>>= 2) i <<= 1;
  return i;
}

const MAX_COST_MIN = 256;
const HEUR_MIN_COST = 256;
const SNAKE = 20;
const K_HEUR = 4;
const MAX_EQ_LIMIT = 1024;
const SCAN_WINDOW = 100;
const RUN_FACTOR = 4;

/** Myers' divide and conquer over the lines that can match at all. */
class Myers {
  private readonly fwd: Int32Array;
  private readonly bwd: Int32Array;
  private readonly off: number;
  private readonly maxCost: number;
  constructor(
    private readonly a: Int32Array,
    private readonly b: Int32Array,
    /** Position in the full file of each kept line. */
    private readonly ia: Int32Array,
    private readonly ib: Int32Array,
    private readonly ca: Uint8Array,
    private readonly cb: Uint8Array,
  ) {
    const diags = a.length + b.length + 3;
    this.fwd = new Int32Array(2 * diags + 2);
    this.bwd = new Int32Array(2 * diags + 2);
    this.off = b.length + 1;
    this.maxCost = Math.max(roughSqrt(diags), MAX_COST_MIN);
  }

  run(minimal: boolean): void {
    this.solve(0, this.a.length, 0, this.b.length, minimal);
  }

  private solve(a0: number, a1: number, b0: number, b1: number, minimal: boolean): void {
    const { a, b } = this;
    for (;;) {
      while (a0 < a1 && b0 < b1 && a[a0] === b[b0]) {
        a0++;
        b0++;
      }
      while (a0 < a1 && b0 < b1 && a[a1 - 1] === b[b1 - 1]) {
        a1--;
        b1--;
      }
      if (a0 === a1) {
        for (; b0 < b1; b0++) this.cb[this.ib[b0]!] = 1;
        return;
      }
      if (b0 === b1) {
        for (; a0 < a1; a0++) this.ca[this.ia[a0]!] = 1;
        return;
      }
      const s = this.split(a0, a1, b0, b1, minimal);
      this.solve(a0, s.x, b0, s.y, s.minLow);
      a0 = s.x;
      b0 = s.y;
      minimal = s.minHigh;
    }
  }

  /** Find a point on a short path by searching from both corners at once. */
  private split(a0: number, a1: number, b0: number, b1: number, minimal: boolean): { x: number; y: number; minLow: boolean; minHigh: boolean } {
    const { a, b, fwd, bwd, off } = this;
    const dmin = a0 - b1;
    const dmax = a1 - b0;
    const fmid = a0 - b0;
    const bmid = a1 - b1;
    const odd = ((fmid - bmid) & 1) !== 0;
    let fmin = fmid;
    let fmax = fmid;
    let bmin = bmid;
    let bmax = bmid;
    const FAR = 0x7fffffff;
    fwd[off + fmid] = a0;
    bwd[off + bmid] = a1;
    for (let cost = 1; ; cost++) {
      let snake = false;
      // Forward paths, one more edit each round.
      if (fmin > dmin) fwd[off + --fmin - 1] = -1;
      else ++fmin;
      if (fmax < dmax) fwd[off + ++fmax + 1] = -1;
      else --fmax;
      for (let d = fmax; d >= fmin; d -= 2) {
        const down = fwd[off + d - 1]!;
        const right = fwd[off + d + 1]!;
        let x = down >= right ? down + 1 : right;
        const from = x;
        let y = x - d;
        while (x < a1 && y < b1 && a[x] === b[y]) {
          x++;
          y++;
        }
        if (x - from > SNAKE) snake = true;
        fwd[off + d] = x;
        if (odd && bmin <= d && d <= bmax && bwd[off + d]! <= x) return { x, y, minLow: true, minHigh: true };
      }
      // Backward paths.
      if (bmin > dmin) bwd[off + --bmin - 1] = FAR;
      else ++bmin;
      if (bmax < dmax) bwd[off + ++bmax + 1] = FAR;
      else --bmax;
      for (let d = bmax; d >= bmin; d -= 2) {
        const up = bwd[off + d - 1]!;
        const left = bwd[off + d + 1]!;
        let x = up < left ? up : left - 1;
        const from = x;
        let y = x - d;
        while (x > a0 && y > b0 && a[x - 1] === b[y - 1]) {
          x--;
          y--;
        }
        if (from - x > SNAKE) snake = true;
        bwd[off + d] = x;
        if (!odd && fmin <= d && d <= fmax && x <= fwd[off + d]!) return { x, y, minLow: true, minHigh: true };
      }
      if (minimal) continue;

      // Expensive inputs: settle for a path that got far and ends in a long run of matches.
      if (snake && cost > HEUR_MIN_COST) {
        let best = 0;
        let bx = 0;
        let by = 0;
        for (let d = fmax; d >= fmin; d -= 2) {
          const x = fwd[off + d]!;
          const y = x - d;
          const v = x - a0 + (y - b0) - Math.abs(d - fmid);
          if (v > K_HEUR * cost && v > best && a0 + SNAKE <= x && x < a1 && b0 + SNAKE <= y && y < b1) {
            let k = 1;
            while (a[x - k] === b[y - k] && k < SNAKE) k++;
            if (k === SNAKE && a[x - k] === b[y - k]) {
              best = v;
              bx = x;
              by = y;
            }
          }
        }
        if (best > 0) return { x: bx, y: by, minLow: true, minHigh: false };
        for (let d = bmax; d >= bmin; d -= 2) {
          const x = bwd[off + d]!;
          const y = x - d;
          const v = a1 - x + (b1 - y) - Math.abs(d - bmid);
          if (v > K_HEUR * cost && v > best && a0 < x && x <= a1 - SNAKE && b0 < y && y <= b1 - SNAKE) {
            let k = 0;
            while (k < SNAKE - 1 && a[x + k] === b[y + k]) k++;
            if (k === SNAKE - 1 && a[x + k] === b[y + k]) {
              best = v;
              bx = x;
              by = y;
            }
          }
        }
        if (best > 0) return { x: bx, y: by, minLow: false, minHigh: true };
      }

      // Too much work: take whichever side came furthest.
      if (cost >= this.maxCost) {
        let fbest = -1;
        let fx = 0;
        for (let d = fmax; d >= fmin; d -= 2) {
          let x = Math.min(fwd[off + d]!, a1);
          let y = x - d;
          if (b1 < y) {
            x = b1 + d;
            y = b1;
          }
          if (fbest < x + y) {
            fbest = x + y;
            fx = x;
          }
        }
        let bbest = FAR;
        let bx = 0;
        for (let d = bmax; d >= bmin; d -= 2) {
          let x = Math.max(a0, bwd[off + d]!);
          let y = x - d;
          if (y < b0) {
            x = b0 + d;
            y = b0;
          }
          if (x + y < bbest) {
            bbest = x + y;
            bx = x;
          }
        }
        if (a1 + b1 - bbest < fbest - (a0 + b0)) return { x: fx, y: fbest - fx, minLow: true, minHigh: false };
        return { x: bx, y: bbest - bx, minLow: false, minHigh: true };
      }
    }
  }
}

/** Myers over a window of both files, after setting aside lines that cannot help. */
function myersWindow(ha: Int32Array, hb: Int32Array, classes: number, ca: Uint8Array, cb: Uint8Array, a0: number, a1: number, b0: number, b1: number, minimal: boolean): void {
  while (a0 < a1 && b0 < b1 && ha[a0] === hb[b0]) {
    a0++;
    b0++;
  }
  while (a0 < a1 && b0 < b1 && ha[a1 - 1] === hb[b1 - 1]) {
    a1--;
    b1--;
  }
  if (a0 === a1) {
    cb.fill(1, b0, b1);
    return;
  }
  if (b0 === b1) {
    ca.fill(1, a0, a1);
    return;
  }
  trimmedMyers(ha, hb, classes, ca, cb, a0, a1, b0, b1, minimal);
}

function trimmedMyers(ha: Int32Array, hb: Int32Array, classes: number, ca: Uint8Array, cb: Uint8Array, a0: number, a1: number, b0: number, b1: number, minimal: boolean): void {
  const countA = new Int32Array(classes);
  const countB = new Int32Array(classes);
  // Occurrences count over the whole file, common ends included.
  for (let i = 0; i < ha.length; i++) countA[ha[i]!]!++;
  for (let i = 0; i < hb.length; i++) countB[hb[i]!]!++;
  const keep = (h: Int32Array, other: Int32Array, from: number, to: number, changed: Uint8Array): Int32Array => {
    const limit = Math.min(roughSqrt(h.length), MAX_EQ_LIMIT);
    // 0: no partner, 1: normal, 2: too many partners.
    const kind = new Uint8Array(to - from);
    for (let i = from; i < to; i++) {
      const n = other[h[i]!]!;
      kind[i - from] = n === 0 ? 0 : !minimal && n >= limit ? 2 : 1;
    }
    const out = new Int32Array(to - from);
    let n = 0;
    for (let i = 0; i < kind.length; i++) {
      if (kind[i] === 1 || (kind[i] === 2 && !surrounded(kind, i))) out[n++] = i + from;
      else changed[i + from] = 1;
    }
    return out.subarray(0, n);
  };
  const ia = keep(ha, countB, a0, a1, ca);
  const ib = keep(hb, countA, b0, b1, cb);
  const pick = (h: Int32Array, idx: Int32Array): Int32Array => {
    const out = new Int32Array(idx.length);
    for (let i = 0; i < idx.length; i++) out[i] = h[idx[i]!]!;
    return out;
  };
  new Myers(pick(ha, ia), pick(hb, ib), ia, ib, ca, cb).run(minimal);
}

/** A very common line in the middle of lines without partners only adds noise. */
function surrounded(kind: Uint8Array, i: number): boolean {
  const scan = (step: 1 | -1): { lone: number; common: number } => {
    let lone = 0;
    let common = 1;
    for (let r = 1; r <= SCAN_WINDOW; r++) {
      const k = i + step * r;
      if (k < 0 || k >= kind.length) break;
      if (kind[k] === 0) lone++;
      else if (kind[k] === 2) common++;
      else break;
    }
    return { lone, common };
  };
  const before = scan(-1);
  if (before.lone === 0) return false;
  const after = scan(1);
  if (after.lone === 0) return false;
  const lone = before.lone + after.lone;
  const common = before.common + after.common;
  return common * RUN_FACTOR < common + lone;
}

// ---- patience

/** Match lines unique to both sides, keep the longest increasing run, and recurse between them. */
function patience(ha: Int32Array, hb: Int32Array, classes: number, ca: Uint8Array, cb: Uint8Array, anchored: Uint8Array | null, a0: number, a1: number, b0: number, b1: number): void {
  if (a0 === a1) {
    cb.fill(1, b0, b1);
    return;
  }
  if (b0 === b1) {
    ca.fill(1, a0, a1);
    return;
  }
  const seenA = new Map<number, number>();
  for (let i = a0; i < a1; i++) seenA.set(ha[i]!, seenA.has(ha[i]!) ? -1 : i);
  const inB = new Map<number, number>();
  let any = false;
  for (let j = b0; j < b1; j++) {
    const h = hb[j]!;
    if (!seenA.has(h)) continue;
    any = true;
    inB.set(h, inB.has(h) ? -1 : j);
  }
  if (!any) {
    ca.fill(1, a0, a1);
    cb.fill(1, b0, b1);
    return;
  }
  // Patience sorting on the positions in b.
  const nodes: { a: number; b: number; prev: number }[] = [];
  const top: number[] = [];
  let anchorPile = -1;
  for (let i = a0; i < a1; i++) {
    const h = ha[i]!;
    if (seenA.get(h) !== i) continue;
    const j = inB.get(h);
    if (j === undefined || j < 0) continue;
    let lo = -1;
    let hi = top.length;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >> 1;
      if (nodes[top[mid]!]!.b > j) hi = mid;
      else lo = mid;
    }
    const at = lo + 1;
    if (at <= anchorPile) continue;
    nodes.push({ a: i, b: j, prev: lo < 0 ? -1 : top[lo]! });
    if (anchored?.[h]) {
      anchorPile = at;
      top.length = at;
    }
    top[at] = nodes.length - 1;
  }
  if (top.length === 0) {
    myersAlone(ha, hb, classes, ca, cb, a0, a1, b0, b1);
    return;
  }
  const run: { a: number; b: number }[] = [];
  for (let n = top[top.length - 1]!; n >= 0; n = nodes[n]!.prev) run.push(nodes[n]!);
  run.reverse();
  let x = a0;
  let y = b0;
  let k = 0;
  for (;;) {
    // Grow the match upwards from the next anchor, then downwards from it.
    let nx = a1;
    let ny = b1;
    if (k < run.length) {
      nx = run[k]!.a;
      ny = run[k]!.b;
      while (nx > x && ny > y && ha[nx - 1] === hb[ny - 1]) {
        nx--;
        ny--;
      }
    }
    while (x < nx && y < ny && ha[x] === hb[y]) {
      x++;
      y++;
    }
    if (nx > x || ny > y) patience(ha, hb, classes, ca, cb, anchored, x, nx, y, ny);
    if (k >= run.length) return;
    while (k + 1 < run.length && run[k + 1]!.a === run[k]!.a + 1 && run[k + 1]!.b === run[k]!.b + 1) k++;
    x = run[k]!.a + 1;
    y = run[k]!.b + 1;
    k++;
  }
}

/** Myers on a window treated as two files of their own. */
function myersAlone(ha: Int32Array, hb: Int32Array, classes: number, ca: Uint8Array, cb: Uint8Array, a0: number, a1: number, b0: number, b1: number): void {
  const sa = new Uint8Array(a1 - a0);
  const sb = new Uint8Array(b1 - b0);
  myersWindow(ha.subarray(a0, a1), hb.subarray(b0, b1), classes, sa, sb, 0, a1 - a0, 0, b1 - b0, false);
  ca.set(sa, a0);
  cb.set(sb, b0);
}

// ---- histogram

const MAX_CHAIN = 64;

/** Like patience, but anchors on the rarest common region instead of only unique lines. */
function histogram(ha: Int32Array, hb: Int32Array, classes: number, ca: Uint8Array, cb: Uint8Array, a0: number, a1: number, b0: number, b1: number): void {
  for (;;) {
    if (a0 === a1 && b0 === b1) return;
    if (a0 === a1) {
      cb.fill(1, b0, b1);
      return;
    }
    if (b0 === b1) {
      ca.fill(1, a0, a1);
      return;
    }
    // Chains of equal lines in a, nearest to the top first.
    const head = new Map<number, number>();
    const next = new Int32Array(a1 - a0).fill(-1);
    const count = new Map<number, number>();
    for (let i = a1 - 1; i >= a0; i--) {
      const h = ha[i]!;
      const had = head.get(h);
      if (had !== undefined) next[i - a0] = had;
      head.set(h, i);
      count.set(h, (count.get(h) ?? 0) + 1);
    }
    let best = { a0: 0, a1: 0, b0: 0, b1: 0 };
    let rarest = MAX_CHAIN + 1;
    let common = false;
    let found = false;
    for (let j = b0; j < b1; ) {
      let step = j + 1;
      const h = hb[j]!;
      const c = count.get(h);
      if (c === undefined) {
        j = step;
        continue;
      }
      if (c > rarest) {
        common = true;
        j = step;
        continue;
      }
      common = true;
      for (let i = head.get(h)!; i >= 0; ) {
        let np = next[i - a0]!;
        let as = i;
        let bs = j;
        let ae = i;
        let be = j;
        let rc = c;
        while (as > a0 && bs > b0 && ha[as - 1] === hb[bs - 1]) {
          as--;
          bs--;
          if (rc > 1) rc = Math.min(rc, count.get(ha[as]!)!);
        }
        while (ae < a1 - 1 && be < b1 - 1 && ha[ae + 1] === hb[be + 1]) {
          ae++;
          be++;
          if (rc > 1) rc = Math.min(rc, count.get(ha[ae]!)!);
        }
        if (step <= be) step = be + 1;
        if (best.a1 - best.a0 < ae - as || rc < rarest) {
          best = { a0: as, a1: ae, b0: bs, b1: be };
          rarest = rc;
          found = true;
        }
        while (np >= 0 && np <= ae) np = next[np - a0]!;
        i = np;
      }
      j = step;
    }
    if (common && rarest > MAX_CHAIN) {
      myersAlone(ha, hb, classes, ca, cb, a0, a1, b0, b1);
      return;
    }
    if (!found) {
      ca.fill(1, a0, a1);
      cb.fill(1, b0, b1);
      return;
    }
    histogram(ha, hb, classes, ca, cb, a0, best.a0, b0, best.b0);
    a0 = best.a1 + 1;
    b0 = best.b1 + 1;
  }
}

// ---- sliding

const MAX_INDENT = 200;
const MAX_BLANKS = 20;
const MAX_SLIDE = 100;

/** Columns before the first visible character, or -1 for a blank line. */
function indentOf(line: BStr): number {
  let n = 0;
  for (let i = 0; i < line.length; i++) {
    const c = line.charCodeAt(i);
    if (!isSpaceCode(c)) return n;
    if (c === 32) n++;
    else if (c === 9) n += 8 - (n % 8);
    if (n >= MAX_INDENT) return MAX_INDENT;
  }
  return -1;
}

/** How bad it would look to cut the file before line `at`. */
function cutScore(l: readonly BStr[], at: number, into: { indent: number; penalty: number }): void {
  let indent = -1;
  let atEnd = false;
  if (at >= l.length) atEnd = true;
  else indent = indentOf(l[at]!);
  let preBlank = 0;
  let preIndent = -1;
  for (let i = at - 1; i >= 0; i--) {
    preIndent = indentOf(l[i]!);
    if (preIndent !== -1) break;
    if (++preBlank === MAX_BLANKS) {
      preIndent = 0;
      break;
    }
  }
  let postBlank = 0;
  let postIndent = -1;
  for (let i = at + 1; i < l.length; i++) {
    postIndent = indentOf(l[i]!);
    if (postIndent !== -1) break;
    if (++postBlank === MAX_BLANKS) {
      postIndent = 0;
      break;
    }
  }
  if (preIndent === -1 && preBlank === 0) into.penalty += 1;
  if (atEnd) into.penalty += 21;
  const post = indent === -1 ? 1 + postBlank : 0;
  const total = preBlank + post;
  into.penalty += -30 * total + 6 * post;
  const own = indent !== -1 ? indent : postIndent;
  const anyBlank = total !== 0;
  into.indent += own;
  if (own === -1 || preIndent === -1 || own === preIndent) return;
  if (own > preIndent) into.penalty += anyBlank ? 10 : -4;
  else if (postIndent !== -1 && postIndent > own) into.penalty += anyBlank ? 17 : 24;
  else into.penalty += anyBlank ? 17 : 23;
}

/** Compares a run that has moved with what it now stands beside: they may have lines in common. */
type Again = (start: number, end: number, otherStart: number, otherEnd: number) => void;

/**
 * A changed run can often move up or down without changing the result. Line it
 * up with a change on the other side when possible, else cut where the text
 * suggests a boundary, else push it down as far as it goes.
 */
function slide(h: Int32Array, l: readonly BStr[], own: Uint8Array, other: Uint8Array, heuristic: boolean, again: Again | null): void {
  const n = h.length;
  const on = other.length;
  // Current run in this file, and the run in the other file at the same place.
  let start = 0;
  let end = 0;
  let os = 0;
  let oe = 0;
  while (end < n && own[end]) end++;
  while (oe < on && other[oe]) oe++;
  const next = (): boolean => {
    if (end === n) return false;
    start = end + 1;
    for (end = start; end < n && own[end]; end++);
    return true;
  };
  const otherNext = (): void => {
    os = oe + 1;
    for (oe = os; oe < on && other[oe]; oe++);
  };
  const otherPrev = (): void => {
    oe = os - 1;
    for (os = oe; os > 0 && other[os - 1]; os--);
  };
  const up = (): boolean => {
    if (start > 0 && h[start - 1] === h[end - 1]) {
      own[--start] = 1;
      own[--end] = 0;
      while (start > 0 && own[start - 1]) start--;
      return true;
    }
    return false;
  };
  const down = (): boolean => {
    if (end < n && h[start] === h[end]) {
      own[start++] = 0;
      own[end++] = 1;
      while (end < n && own[end]) end++;
      return true;
    }
    return false;
  };
  for (;;) {
    if (end !== start) {
      const [foundStart, foundEnd] = [start, end];
      let size: number;
      let earliest: number;
      let matching: number;
      do {
        size = end - start;
        matching = -1;
        while (up()) otherPrev();
        earliest = end;
        if (oe > os) matching = end;
        for (;;) {
          if (!down()) break;
          otherNext();
          if (oe > os) matching = end;
        }
      } while (size !== end - start);
      if (end === earliest) {
        // nowhere to go
      } else if (matching !== -1) {
        while (oe === os) {
          if (!up()) break;
          otherPrev();
        }
      } else if (heuristic) {
        let best = -1;
        let score = { indent: 0, penalty: 0 };
        let shift = Math.max(earliest, end - size - 1, end - MAX_SLIDE);
        for (; shift <= end; shift++) {
          const s = { indent: 0, penalty: 0 };
          cutScore(l, shift, s);
          cutScore(l, shift - size, s);
          const cmp = (s.indent > score.indent ? 1 : 0) - (s.indent < score.indent ? 1 : 0);
          if (best === -1 || 60 * cmp + (s.penalty - score.penalty) <= 0) {
            score = s;
            best = shift;
          }
        }
        while (end > best) {
          if (!up()) break;
          otherPrev();
        }
      }
      if (again && (start !== foundStart || end !== foundEnd) && oe > os) again(start, end, os, oe);
    }
    if (!next()) break;
    otherNext();
  }
}

// ---- entry points

function script(ca: Uint8Array, cb: Uint8Array): Change[] {
  const out: Change[] = [];
  let i = 0;
  let j = 0;
  while (i < ca.length || j < cb.length) {
    if ((i < ca.length && ca[i]) || (j < cb.length && cb[j])) {
      const a = i;
      const b = j;
      while (i < ca.length && ca[i]) i++;
      while (j < cb.length && cb[j]) j++;
      out.push({ a, aLen: i - a, b, bLen: j - b });
    } else {
      i++;
      j++;
    }
  }
  return out;
}

/** Changes that turn `a` into `b`. Lines keep their newline characters. */
export function diffLines(a: readonly BStr[], b: readonly BStr[], o: XdiffOptions = {}): Change[] {
  const { ha, hb, classes } = classify(a, b, o);
  const ca = new Uint8Array(a.length);
  const cb = new Uint8Array(b.length);
  const alg = o.anchors?.length ? "patience" : (o.algorithm ?? "myers");
  if (alg === "patience" || alg === "histogram") {
    if (alg === "patience") {
      let anchored: Uint8Array | null = null;
      if (o.anchors?.length) {
        anchored = new Uint8Array(classes);
        a.forEach((l, i) => {
          if (o.anchors!.some((x) => l.startsWith(x))) anchored![ha[i]!] = 1;
        });
      }
      patience(ha, hb, classes, ca, cb, anchored, 0, a.length, 0, b.length);
    } else histogram(ha, hb, classes, ca, cb, 0, a.length, 0, b.length);
  } else {
    myersWindow(ha, hb, classes, ca, cb, 0, a.length, 0, b.length, alg === "minimal");
  }
  const heuristic = o.indentHeuristic ?? true;
  const again = alg === "histogram";
  slide(ha, a, ca, cb, heuristic, again ? (a0, a1, b0, b1) => myersAlone(ha, hb, classes, ca, cb, a0, a1, b0, b1) : null);
  slide(hb, b, cb, ca, heuristic, again ? (b0, b1, a0, a1) => myersAlone(hb, ha, classes, cb, ca, b0, b1, a0, a1) : null);
  return script(ca, cb);
}
