import type { Env } from "../context.js";
import type { HttpCall, HttpReply, Listening } from "../server/http-handler.js";
import type { BStr } from "../util/bytes.js";
import type { GitErrorCode } from "../util/errors.js";
import type { Callbacks } from "./callbacks.js";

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
export interface Listeners extends Callbacks {
  signal: AbortSignal;
  /** Gets the output to read while it is written. It does not wait for the end then. */
  onOutput?: ((output: ReadableStream<Uint8Array>) => void) | undefined;
}

/** Runs commands and answers requests away from the thread that asks. */
export interface Threads {
  run(task: Task, on: Listeners): Promise<Outcome>;
  serve(call: HttpCall, on: Listening): Promise<HttpReply>;
  close(): Promise<void>;
}
