import type { Oid } from "../objects/hash.js";
import type { GraphLinks } from "./walk.js";

/** Draws the lines of history to the left of a log, one row of text at a time. */

/** A column that waits for a commit. */
interface Lane {
  oid: Oid;
  color: number;
  /** A merge has brought it in, as another parent than the first. */
  joined: boolean;
}

/** The end of a line on its way to its lane: `at` is where it was drawn last. */
interface Thread {
  at: number;
  lane: number;
}

export interface GraphStyle {
  /** Escape sequences to pick from; none for plain text. */
  colors: readonly string[];
  reset: string;
  /** Lanes to show at most; 0 for all. */
  limit: number;
  /** Set commits without shown parents apart from what follows. */
  indent: boolean;
}

/** What the drawer has to know about a commit that comes later. */
export interface Upcoming {
  oid: Oid;
  root: boolean;
  last: boolean;
}

/** Steps of indentation before starting over. */
const CASCADE = 4;

type Phase = "idle" | "skip" | "connect" | "widen" | "commit" | "fork" | "merge";

/** Characters of a row, by column. */
class Row {
  private readonly chars: string[] = [];
  private readonly colors: number[] = [];
  /** Column that stands for all that follows because there are too many lanes. */
  stop = Infinity;

  get length(): number {
    return this.stop < Infinity ? 0 : this.chars.length;
  }
  put(col: number, ch: string, color = -1): void {
    this.chars[col] = ch;
    this.colors[col] = color;
  }
  /** Filled up to `width` columns. */
  text(style: GraphStyle, width: number): string {
    const { chars, colors, stop } = this;
    let out = "";
    const n = Math.min(chars.length, stop);
    for (let i = 0; i < n; i++) out += this.cell(style, chars[i], colors[i]!);
    const cut = stop < Infinity;
    if (cut) out += " ".repeat(stop - n) + "~ ";
    return out + " ".repeat(Math.max(0, width - (cut ? stop + 2 : n)));
  }
  private cell(style: GraphStyle, ch: string | undefined, color: number): string {
    if (ch === undefined) return " ";
    if (color < 0 || !style.colors.length) return ch;
    return style.colors[color % style.colors.length]! + ch + style.reset;
  }
}

export class LaneGraph {
  private before: Lane[] = [];
  private after: Lane[] = [];
  private threads: Thread[] = [];
  private phase: Phase = "idle";
  private color: number;
  private mark = "*";
  private at = 0;
  /** First parent goes to a lane on the left. */
  private leansLeft = false;
  private parents: number[] = [];
  /** Lanes that come in between by the merge. */
  private shift = 0;
  private dashes = 0;
  private widened = 0;
  private width = 0;
  /** Lanes from this one on follow the slant of the last fork. */
  private slantFrom = Infinity;
  /** That fork moved them. */
  private pushed = false;
  /** Lanes that a thread has just come to from the right. */
  private arrived = new Set<number>();
  private indented = 0;
  /** It had a lane that leads there. */
  private connects = false;
  private cascade = 0;
  /** Lanes to show. */
  private readonly limit: number;

  constructor(private readonly style: GraphStyle) {
    this.color = Math.max(0, style.colors.length - 1);
    this.limit = style.limit > 0 ? style.limit : Infinity;
  }

  /** The rows of the last commit are all drawn. */
  get done(): boolean {
    return this.phase === "idle";
  }

  /** The row with the commit has been drawn. */
  get commitShown(): boolean {
    return this.phase === "idle" || this.phase === "fork" || this.phase === "merge";
  }

  /** Go on with the next commit. */
  next(oid: Oid, { edges: parents, root }: GraphLinks, mark: string, upcoming: Upcoming | null): void {
    this.before = this.after;
    this.mark = mark;
    const lanes = this.before;
    const known = lanes.findIndex((l) => l.oid === oid);
    this.at = known < 0 ? lanes.length : known;
    const n = parents.length;
    const next: Lane[] = [];
    const add = (oid: Oid, color: number, joined: boolean): number => {
      const i = next.findIndex((l) => l.oid === oid);
      if (i < 0) return next.push({ oid, color, joined }) - 1;
      if (joined) next[i] = { oid, color, joined };
      return i;
    };
    const targets: number[] = [];
    const count = Math.max(lanes.length, this.at + 1);
    this.parents = [];
    if (known < 0 && n === 1) this.color++;
    for (let i = 0; i < count; i++) {
      if (i !== this.at) {
        targets.push(add(lanes[i]!.oid, lanes[i]!.color, lanes[i]!.joined));
        continue;
      }
      for (const p of parents) {
        if (n > 1) this.color++;
        this.parents.push(add(p, lanes.find((l) => l.oid === p)?.color ?? this.color, this.parents.length > 0));
      }
      targets.push(-1);
    }
    this.after = next;
    const { at } = this;
    this.leansLeft = n > 1 && this.parents[0]! < at;
    const right = n - (this.leansLeft ? 1 : 0);
    const fused = n > 1 && right > 1 && at + 1 < lanes.length && this.parents[n - 1] === targets[at + 1];
    this.shift = n > 1 ? right - 1 - (fused ? 1 : 0) : 0;
    this.dashes = n > 1 ? Math.max(0, right - 2) : 0;
    this.threads = [];
    for (let i = 0; i < count; i++) {
      if (i < at) this.threads.push({ at: 2 * i, lane: targets[i]! });
      else if (i > at) this.threads.push({ at: 2 * (i + this.shift), lane: targets[i]! });
      else {
        this.parents.forEach((lane, j) => {
          const k = j - (this.leansLeft ? 1 : 0);
          this.threads.push({ at: k < 0 ? 2 * at - 1 : 2 * (at + k), lane });
        });
      }
    }
    this.width = 2 * Math.max(count, count + this.shift, next.length);
    this.widened = 0;
    const step = this.cascade;
    this.indented = this.cascade = 0;
    if (root && mark !== "o" && this.style.indent && !lanes[known]?.joined) this.placeRoot(step, upcoming);
    this.connects = this.indented > 0 && !step && known >= 0;
    this.phase = this.phase === "idle" ? this.start() : "skip";
  }

  private start(): Phase {
    return this.connects ? "connect" : this.beforeCommit();
  }

  /**
   * A commit without parents would look like the child of whatever comes below it.
   * It moves to the right then; in a row of several each goes a step further.
   */
  private placeRoot(step: number, upcoming: Upcoming | null): void {
    if (!upcoming || this.at < this.after.length) return;
    const more = upcoming.root && !upcoming.last;
    const apart = this.after.some((l) => l.oid === upcoming.oid);
    this.indented = step || (more || apart ? 0 : 1);
    if (more && (step || !apart)) this.cascade = (step + 1) % CASCADE;
  }

  private beforeCommit(): Phase {
    return this.dashes > 0 && this.at + 1 < this.before.length ? "widen" : "commit";
  }

  /** The next row, and whether it is the one with the commit. */
  row(): { text: string; commit: boolean } {
    switch (this.phase) {
      case "skip": return this.skip();
      case "connect": return this.connect();
      case "widen": return this.widen();
      case "commit": return this.commitRow();
      case "fork": return this.fork();
      case "merge": return this.merge();
      case "idle": return { text: this.padding(), commit: false };
    }
  }

  /** Lines on the slant go on like that only in the very next row. */
  private settle(): void {
    this.slantFrom = Infinity;
    this.arrived.clear();
  }

  /** Where text starts. */
  get columns(): number {
    return this.clamp(this.width) + 2 * this.indented;
  }
  private clamp(width: number): number {
    return Math.min(width, 2 * this.limit + 2);
  }
  private finish(r: Row, commit = false): { text: string; commit: boolean } {
    // Rows that are wider than the limit still have a blank in the end, unless the last lane was pushed there.
    const full = this.pushed && !commit && this.before.length === this.limit;
    return { text: r.text(this.style, Math.max(full ? 0 : r.length + 1, this.columns)), commit };
  }

  /** The lanes below the commit, for text that needs more rows. */
  padding(): string {
    return this.lanes(this.after, this.columns);
  }

  /** A row to set the commit apart from the one above. */
  gap(): string {
    if (this.phase !== "commit") return this.row().text;
    this.settle();
    if (this.parents.length > 2 && this.leansLeft) return this.lanes(this.before, this.clamp(Math.max(this.width, 2 * this.before.length + 1)), this.at + 1);
    return this.lanes(this.before, this.clamp(this.width));
  }

  /** Lanes from `moved` on stand a bit to the right. */
  private lanes(lanes: readonly Lane[], width: number, moved = Infinity): string {
    const r = new Row();
    lanes.forEach((l, i) => r.put(i < moved ? 2 * i : 2 * i + 1, "|", l.color));
    if (lanes.length > this.limit) r.stop = 2 * this.limit;
    return r.text(this.style, width);
  }

  /** Stands for commits that were not shown. */
  private skip(): { text: string; commit: boolean } {
    this.phase = this.start();
    this.settle();
    return { text: "...".padEnd(this.width), commit: false };
  }

  private connect(): { text: string; commit: boolean } {
    const r = new Row();
    this.before.forEach((l, i) => {
      if (i === this.at) r.put(2 * i + 1, "\\", l.color);
      else r.put(2 * i, "|", l.color);
    });
    this.phase = this.beforeCommit();
    return { text: r.text(this.style, 2 * this.at + 3), commit: false };
  }

  /** Make room for the dashes of a merge with many parents. */
  private widen(): { text: string; commit: boolean } {
    const r = new Row();
    this.before.forEach((l, i) => {
      if (i <= this.at) r.put(2 * i, "|", l.color);
      else if (i >= this.limit) r.stop = Math.min(r.stop, 2 * i + this.widened);
      else if (this.widened > 0) r.put(2 * i + this.widened, "\\", l.color);
      else r.put(2 * i, i >= this.slantFrom ? "\\" : "|", l.color);
    });
    if (++this.widened >= 2 * this.dashes) this.phase = "commit";
    return this.finish(r);
  }

  private commitRow(): { text: string; commit: boolean } {
    const r = new Row();
    const { at, limit } = this;
    const mark = 2 * (at + this.indented);
    // Dashes to lanes beyond the limit end early, one column further than the others would.
    const room = Math.max(0, limit - at);
    const cut = this.dashes >= room;
    const dashes = cut ? room : this.dashes;
    this.before.forEach((l, i) => {
      if (i === at) return;
      const target = this.after.findIndex((x) => x.oid === l.oid);
      let ch = "|";
      let col = 2 * i;
      if (i > at && this.dashes > 0) {
        if (this.shift > this.dashes) ch = "\\";
        col += 2 * dashes + (cut ? 1 : 0);
      } else if (this.shift > 0) {
        if (this.pushed && i > at && i >= this.slantFrom) ch = "\\";
      } else if (this.arrived.has(i) && target < i) ch = "/";
      if (i >= limit) r.stop = Math.min(r.stop, at === limit ? Infinity : col);
      else r.put(col, ch, l.color);
    });
    if (at <= limit) r.put(mark, this.mark);
    else r.stop = 2 * limit;
    for (let d = 0; d < dashes; d++) {
      const color = this.after[this.parents[this.parents.length - this.dashes + d]!]!.color;
      r.put(2 * (at + d) + 1, "-", color);
      if (d < dashes - 1) r.put(2 * (at + d) + 2, "-", color);
      else if (!cut) r.put(2 * (at + d) + 2, ".", color);
      else {
        r.put(2 * (at + d) + 2, "~");
        r.put(2 * (at + d) + 3, " ");
      }
    }
    this.settle();
    // Nothing to see of a fork beyond the limit, unless it leads back.
    const forks = this.parents.length > 1 && (at < limit || this.parents[0]! < limit);
    if (!forks && this.leansLeft) this.across(new Row(), this.threads[at]!, new Set());
    this.phase = forks ? "fork" : this.settled();
    return this.finish(r, true);
  }

  /** Lines from a merge to its parents. */
  private fork(): { text: string; commit: boolean } {
    const r = new Row();
    const { at, shift } = this;
    const colorOf = (t: Thread): number => this.after[t.lane]!.color;
    const n = this.parents.length;
    const lean = this.leansLeft ? 1 : 0;
    const apart = shift > this.dashes;
    // Parents fit in more easily than lanes do.
    const most = 2 * (this.limit - at) - 1 - lean;
    const room = Math.max(1, most);
    if (at >= this.limit) r.stop = 2 * this.limit;
    else if (n - 1 - lean > (at < this.before.length ? most : room)) r.stop = 2 * (at + room);
    this.threads.forEach((t, i) => {
      const j = i - at;
      const own = j >= 0 && j < n;
      const lane = i - n + 1;
      if (j >= n && lane >= this.limit) r.stop = Math.min(r.stop, t.at - (apart ? 1 : 0) - (lane - 1 > at ? 1 : 0));
      else if (own && j > lean) r.put(t.at - 1, "\\", colorOf(t));
      else if (own && j < lean) r.put(t.at, "/", colorOf(t));
      else if (!own && j >= n && apart) r.put(t.at - 1, "\\", colorOf(t));
      else r.put(t.at, "|", colorOf(t));
    });
    this.slantFrom = at + 1;
    this.pushed = shift > this.dashes;
    const first = this.threads[at]!;
    if (lean) this.across(r, first, new Set());
    this.phase = this.settled();
    return this.finish(r);
  }

  /** Go on as far as possible in the same row. */
  private across(r: Row, t: Thread, taken: ReadonlySet<number>): void {
    const goal = 2 * t.lane + 3;
    if (t.at - 2 < goal) return;
    for (let c = goal; c <= t.at - 2; c += 2) if (taken.has(c)) return;
    for (let c = goal; c <= t.at - 2; c += 2) r.put(c, "_", this.after[t.lane]!.color);
    t.at = goal;
  }

  private settled(): Phase {
    return this.threads.every((t) => t.at >> 1 === t.lane) ? "idle" : "merge";
  }

  /** Move lines to the left until they are in their lanes. */
  private merge(): { text: string; commit: boolean } {
    const r = new Row();
    const taken = new Map<number, Thread>();
    const left: Thread[] = [];
    this.settle();
    let crossed = false;
    let last = -1;
    this.threads.sort((a, b) => a.at - b.at);
    for (const t of this.threads) {
      if (t.at === last) continue;
      last = t.at;
      const { color } = this.after[t.lane]!;
      if (t.at >> 1 === t.lane) {
        t.at = 2 * t.lane;
        const other = taken.get(t.at);
        if (other) continue;
        r.put(t.at, "|", color);
      } else {
        const other = taken.get(t.at - 1);
        if (!other) t.at--;
        else if (other.lane === t.lane) {
          r.put(t.at, "/", color);
          this.arrived.add(t.lane);
          continue;
        } else {
          t.at -= 2;
        }
        r.put(t.at, "/", color);
        if (t.at >> 1 === t.lane) this.arrived.add(t.lane);
        if (!crossed && (other || t.at > 2 * t.lane + 3)) {
          crossed = true;
          this.across(r, t, new Set(taken.keys()));
        }
      }
      taken.set(t.at, t);
      left.push(t);
    }
    this.threads = left;
    this.phase = this.settled();
    if (Math.max(r.length, 2 * this.after.length) > 2 * this.limit) r.stop = 2 * this.limit;
    return this.finish(r);
  }
}
