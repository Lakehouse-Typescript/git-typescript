import { main } from "../cli/main.js";
import { Context } from "../context.js";
import type { Platform } from "../platform/types.js";
import { Input, MemoryOutput } from "../util/io.js";
import { stoppable } from "./stoppable.js";
import type { Listeners, Outcome, Task } from "./task.js";

export function taskContext(platform: Platform, t: Task, { signal, ...on }: Listeners): Context {
  return new Context({
    platform: signal ? stoppable(platform, signal) : platform,
    env: t.env,
    cwd: t.cwd,
    stdin: Input.fromBytes(t.stdin),
    stdout: new MemoryOutput(),
    stderr: new MemoryOutput(),
    ...on,
  });
}

/** Milliseconds that the other end of a broken connection gets for its last words. */
export const PATIENCE = 2000;

export async function atMost(time: number, work: Promise<unknown>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([work, new Promise((resolve) => (timer = setTimeout(resolve, time)))]);
  clearTimeout(timer);
}

export async function runTask(platform: Platform, t: Task, on: Listeners): Promise<Outcome> {
  const ctx = taskContext(platform, t, on);
  const exitCode = await main(ctx, t.argv);
  if (ctx.leaving.length && !on.signal?.aborted) await atMost(PATIENCE, Promise.all(ctx.leaving));
  return {
    exitCode,
    stdout: (ctx.stdout as MemoryOutput).bytes(),
    stderr: (ctx.stderr as MemoryOutput).text(),
    code: exitCode === 0 ? null : ctx.failure,
  };
}
