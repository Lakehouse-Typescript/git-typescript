import { bin, toText } from "../util/bytes.js";
import type { GitErrorCode } from "../util/errors.js";
import type { Outcome } from "./task.js";
import type { CommandResult } from "./types.js";

/** Longest output that shows when a result is printed for a look. */
const GLANCE = 10_000;

/** What a command printed. Its output is read as text when somebody asks for that. */
export class Result implements CommandResult {
  readonly exitCode: number;
  readonly stderr: string;
  readonly code: GitErrorCode | null;
  readonly #stdout: Uint8Array;
  constructor({ exitCode, stdout, stderr, code }: Outcome) {
    this.exitCode = exitCode;
    this.stderr = toText(stderr);
    this.code = exitCode === 0 ? null : (code ?? (exitCode === 129 ? "USAGE" : "FATAL"));
    this.#stdout = stdout;
  }
  get stdoutBytes(): Uint8Array {
    return this.#stdout;
  }
  get stdout(): string {
    return toText(bin(this.#stdout));
  }
  toJSON(): object {
    const { exitCode, stdout, stderr, code } = this;
    return { exitCode, stdout, stderr, code };
  }
  /** What `console.log` shows in Node.js. */
  [Symbol.for("nodejs.util.inspect.custom")](): object {
    const { exitCode, stderr, code } = this;
    const size = this.#stdout.length;
    return { exitCode, stdout: size > GLANCE ? `${toText(bin(this.#stdout.subarray(0, GLANCE)))}... (${size} bytes)` : this.stdout, stderr, code };
  }
}
