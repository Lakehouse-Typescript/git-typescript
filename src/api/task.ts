import type { Env } from "../context.js";
import type { HttpCall, HttpReply } from "../server/http-handler.js";
import type { BStr } from "../util/bytes.js";
import type { GitErrorCode } from "../util/errors.js";
import type { CredentialCallback, ProgressCallback } from "./callbacks.js";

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
export interface Listeners {
  onCredential?: CredentialCallback;
  onProgress?: ProgressCallback;
  signal?: AbortSignal;
}

/** Runs commands and answers requests away from the thread that asks. */
export interface Threads {
  run(task: Task, on: Listeners): Promise<Outcome>;
  serve(call: HttpCall, log: (text: string) => void): Promise<HttpReply>;
  close(): Promise<void>;
}
