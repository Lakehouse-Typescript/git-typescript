import { main } from "../cli/main.js";
import { Context, type ContextInit, type Env } from "../context.js";
import type { Platform } from "../platform/types.js";
import type { HttpCall, HttpReply } from "../server/http-handler.js";
import type { BStr } from "../util/bytes.js";
import { GitError, type GitErrorCode } from "../util/errors.js";
import { Input, MemoryOutput } from "../util/io.js";
import { stoppable } from "./stoppable.js";

/** One command line with its surroundings, in a form that another thread can take. */
export interface Task {
  argv: BStr[];
  env: Env;
  cwd: BStr;
  stdin: Uint8Array;
}
export interface Outcome {
  exitCode: number;
  stdout: Uint8Array;
  stderr: BStr;
  /** What kind of error ended the command, when that is known. */
  code: GitErrorCode | null;
}
export interface Listeners extends Pick<ContextInit, "onCredential" | "onProgress"> {
  signal?: AbortSignal;
}

/** Runs commands and answers requests away from the thread that asks. */
export interface Threads {
  run(task: Task, on: Listeners): Promise<Outcome>;
  serve(call: HttpCall, log: (text: string) => void): Promise<HttpReply>;
  close(): Promise<void>;
}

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
const PATIENCE = 2000;

async function atMost(time: number, work: Promise<unknown>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([work, new Promise((resolve) => (timer = setTimeout(resolve, time)))]);
  clearTimeout(timer);
}

export async function runTask(platform: Platform, t: Task, on: Listeners): Promise<Outcome> {
  const ctx = taskContext(platform, t, on);
  const exitCode = await main(ctx, t.argv);
  if (ctx.leaving.length) await atMost(PATIENCE, Promise.all(ctx.leaving));
  return {
    exitCode,
    stdout: (ctx.stdout as MemoryOutput).bytes(),
    stderr: (ctx.stderr as MemoryOutput).text(),
    code: ctx.lastError instanceof GitError ? ctx.lastError.code : null,
  };
}
