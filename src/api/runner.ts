import { main } from "../cli/main.js";
import { Context } from "../context.js";
import type { Platform } from "../platform/types.js";
import { Pipe, PipeOutput } from "../transport/pipe.js";
import { Input, MemoryOutput, PipeClosed, type Output } from "../util/io.js";
import { toStream } from "../util/streams.js";
import { stoppable } from "./stoppable.js";
import type { Listeners, Outcome, Task } from "./task.js";

export function taskContext(platform: Platform, t: Task, { signal, ...on }: Listeners, stdout: Output = new MemoryOutput()): Context {
  return new Context({
    ...on,
    platform: stoppable(platform, signal),
    env: t.env,
    cwd: t.cwd,
    stdin: Input.fromBytes(t.stdin),
    stdout,
    stderr: new MemoryOutput(),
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
  if (on.onOutput) return stream(platform, t, on, on.onOutput);
  const collected = new MemoryOutput();
  const outcome = await perform(taskContext(platform, t, on, collected), t);
  return { ...outcome, stdout: collected.bytes() };
}

async function perform(ctx: Context, t: Task): Promise<Outcome> {
  const exitCode = await main(ctx, t.argv);
  if (ctx.leaving.length && !ctx.platform.stop?.aborted) await atMost(PATIENCE, Promise.all(ctx.leaving));
  return { exitCode, stdout: new Uint8Array(0), stderr: (ctx.stderr as MemoryOutput).text(), code: exitCode === 0 ? null : ctx.failure };
}

async function stream(platform: Platform, t: Task, on: Listeners, give: (output: ReadableStream<Uint8Array>) => void): Promise<Outcome> {
  // Somebody who does not read on is not waiting for the rest either.
  const unread = new AbortController();
  const pipe = new Pipe([], () => unread.abort(new PipeClosed()));
  const out = new PipeOutput(pipe);
  give(toStream(pipe));
  try {
    return await perform(taskContext(platform, t, { ...on, signal: AbortSignal.any([on.signal, unread.signal]) }, out), t);
  } finally {
    if (!pipe.closed) out.flush();
    void pipe.end();
  }
}
