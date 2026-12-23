import type { Context } from "../context.js";
import type { BStr } from "./bytes.js";
import { MemoryOutput, type Output } from "./io.js";

/** One of several things to do at the same time. */
export interface Job {
  /** Do it, with error output going to `err`. */
  run(err: Output): Promise<number>;
  done?(status: number): void;
}

/**
 * Work through jobs, up to `most` at once. `next` is asked whenever there is room, so that
 * finished jobs can bring up new ones. The error output of the oldest one is seen at once,
 * that of the others after it.
 */
export async function inParallel(ctx: Context, most: number, label: string, next: () => Job | null): Promise<void> {
  const [area, what] = label.split("/") as [string, string];
  const room = most > 0 ? most : ctx.platform.cpus();
  await ctx.trace.regionAsync(area, `${what} max:${room}`, async () => {
    ctx.trace.log("", `run_processes_parallel: preparing to run up to ${room} tasks`);
    const running: { job: Job; err: Relay; ended: Promise<void> }[] = [];
    // What ended while an older one was still talking.
    const waiting: Relay[] = [];
    for (;;) {
      while (running.length < room) {
        const job = next();
        if (!job) break;
        const err = new Relay(ctx.stderr, room === 1 || !running.length);
        const it = { job, err, ended: Promise.resolve() };
        it.ended = job.run(err).then((status) => {
          running.splice(running.indexOf(it), 1);
          if (err.live) {
            for (const w of waiting.splice(0)) w.open();
            running[0]?.err.open();
          } else waiting.push(err);
          job.done?.(status);
        });
        running.push(it);
      }
      if (!running.length) break;
      await Promise.race(running.map((r) => r.ended));
    }
    ctx.trace.log("", "run_processes_parallel: done");
  });
}

/** Holds text back until it is its turn. */
class Relay implements Output {
  readonly isTTY = false;
  private readonly held = new MemoryOutput();

  constructor(
    private readonly to: Output,
    public live: boolean,
  ) {}
  get fd(): number | null {
    return this.live ? this.to.fd : null;
  }
  write(data: BStr | Uint8Array): void {
    (this.live ? this.to : this.held).write(data);
  }
  flush(): void {
    if (this.live) this.to.flush();
  }
  open(): void {
    if (this.live) return;
    this.live = true;
    this.to.write(this.held.bytes());
    this.held.clear();
  }
}
