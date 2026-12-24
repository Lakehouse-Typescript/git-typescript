import type { Context } from "../context.js";
import { humanBytes } from "./human.js";

/** Throughput is averaged over this many samples. */
const SAMPLES = 8;
const SAMPLE_MS = 500;
/** The callback of the context hears no more often than this. */
export const TELL_MS = 100;

/** A line such as "Receiving objects:  45% (9/20)" on stderr, redrawn as work goes on. */
export class Progress {
  private done = 0;
  private percent = -1;
  private readonly start: number;
  private lastDraw: number;
  private shownLength = 0;
  private split = false;
  private drawn = false;
  private bytes: number | null = null;
  private rate = "";
  private samples: { at: number; bytes: number }[] = [];
  private ended = false;
  private updated = false;
  private told = 0;
  /** Up to this many bytes the line leaves the speed out: it would not mean anything. */
  tooFast = 0;

  constructor(
    readonly ctx: Context,
    readonly title: string,
    /** 0 when unknown. */
    readonly total: number,
    /** Wait this long before showing anything. */
    readonly delayMs = 0,
    /** Without a line, only the callback of the context hears about it. */
    readonly visible = true,
  ) {
    this.start = this.lastDraw = ctx.platform.now();
    if (visible) ctx.trace.enter("progress", title);
  }

  /** Null when there is nobody to tell. */
  static open(ctx: Context, visible: boolean, title: string, total: number): Progress | null {
    return visible || ctx.onProgress ? new Progress(ctx, title, total, 0, visible) : null;
  }

  /** For work that is usually quick: silent unless it takes a while. */
  static delayed(ctx: Context, title: string, total: number): Progress {
    const v = ctx.env["GIT_PROGRESS_DELAY"];
    return new Progress(ctx, title, total, v !== undefined && /^\d+$/.test(v) ? Number(v) * 1000 : 2000);
  }

  update(done: number, bytes?: number): void {
    this.done = done;
    this.updated = true;
    if (bytes !== undefined) this.sample(bytes);
    if (this.ctx.onProgress && this.ctx.platform.now() - this.told >= TELL_MS) this.tell(false);
    if (!this.visible) return;
    if (this.total > 0) {
      const p = Math.floor((done * 100) / this.total);
      if (p !== this.percent) {
        if (this.waiting()) return;
        this.percent = p;
        this.draw("\r");
        return;
      }
    }
    const now = this.ctx.platform.now();
    if (now - this.lastDraw >= 1000 && now - this.start >= this.delayMs) this.draw("\r");
  }

  private tell(finished: boolean): void {
    this.told = this.ctx.platform.now();
    const { title, done, total, bytes } = this;
    this.ctx.onProgress?.({ title, done, total, ...(bytes === null ? {} : { bytes }), finished, remote: false });
  }

  private waiting(): boolean {
    return this.delayMs > 0 && !this.drawn && this.ctx.platform.now() - this.start < this.delayMs;
  }

  private sample(bytes: number): void {
    this.bytes = bytes;
    const now = this.ctx.platform.now();
    const s = this.samples;
    if (s.length === 0) {
      s.push({ at: now, bytes });
      return;
    }
    if (now - s[s.length - 1]!.at < SAMPLE_MS) return;
    s.push({ at: now, bytes });
    if (s.length > SAMPLES) s.shift();
    this.rate = this.speed(s[0]!.bytes, s[0]!.at, now);
  }
  private speed(from: number, since: number, now: number): string {
    if (this.bytes! <= this.tooFast) return "";
    const rate = Math.floor(((this.bytes! - from) * 1000) / Math.max(1, now - since));
    return `, ${humanBytes(this.bytes!)} | ${humanBytes(rate, true)}`;
  }

  private draw(end: string): void {
    let line = this.total > 0 ? `${String(this.percent < 0 ? 0 : this.percent).padStart(3)}% (${this.done}/${this.total})` : `${this.done}`;
    line += this.rate;
    const clear = this.shownLength > line.length ? " ".repeat(this.shownLength - line.length) : "";
    const width = this.ctx.platform.columns() ?? (Number(this.ctx.env["COLUMNS"]) || 80);
    if (this.split) {
      this.ctx.err(`  ${line}${end === "\r" ? clear : ""}${end}`);
    } else if (end === "\r" && this.title.length + 2 + line.length > width) {
      this.ctx.err(`${this.title}:`.padEnd(width) + `\n  ${line}${end}`);
      this.split = true;
    } else {
      this.ctx.err(`${this.title}: ${line}${end === "\r" ? clear : ""}${end}`);
    }
    this.shownLength = line.length;
    this.drawn = true;
    this.lastDraw = this.ctx.platform.now();
  }

  /** Final line, ending in ", done." */
  stop(message = "done"): void {
    if (this.ended) return;
    this.ended = true;
    this.tell(true);
    if (!this.visible) return;
    const { trace } = this.ctx;
    if (this.total > 0) trace.data("progress", "total_objects", this.total);
    if (this.bytes !== null) trace.data("progress", "total_bytes", this.bytes);
    trace.leave("progress", this.title);
    if (!this.updated || this.waiting()) return;
    if (this.bytes !== null) this.rate = this.speed(0, this.start, this.ctx.platform.now());
    if (this.total > 0) this.percent = Math.floor((this.done * 100) / this.total);
    this.draw(`, ${message}.\n`);
  }
}
