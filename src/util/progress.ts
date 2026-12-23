import type { Context } from "../context.js";
import { pending } from "./pending.js";

/** A line such as "Receiving objects:  45% (9/20)" on stderr, redrawn as work goes on. */
export class Progress {
  constructor(
    readonly ctx: Context,
    readonly title: string,
    /** 0 when unknown. */
    readonly total: number,
    /** Wait this long before showing anything. */
    readonly delayMs = 0,
  ) {}
  update(_done: number, _bytes?: number): void {
    pending("progress");
  }
  /** Final line, ending in ", done." */
  stop(_message = "done"): void {
    pending("progress");
  }
}
