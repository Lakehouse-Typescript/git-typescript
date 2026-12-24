import { GitError } from "../util/errors.js";
import type { CommandResult } from "./types.js";

/** A command ended with a status that means failure. */
export class GitCommandError extends GitError {
  override readonly name: string = "GitCommandError";
  /** Everything the command printed. Left out when the error is shown. */
  declare readonly result: CommandResult;
  constructor(
    readonly args: readonly string[],
    result: CommandResult,
  ) {
    super(result.code ?? "FATAL", explain(result, args), { exitCode: result.exitCode });
    Object.defineProperty(this, "result", { value: result, enumerable: false });
  }
}

/** What an error message says: its errors, each with the lines that belong to it, or whatever else there is. */
function explain({ stdout, stderr, code, exitCode }: CommandResult, args: readonly string[]): string {
  const told: string[] = [];
  let within = false;
  // Progress is written over with carriage returns.
  const lines = stderr.split("\n").map((l) => l.slice(l.lastIndexOf("\r") + 1));
  for (const [i, line] of lines.entries()) {
    const start = /^(?:fatal|error): (.*)$/.exec(line);
    if (start) within = true;
    // An empty line ends the message, unless a command to type comes next.
    else if (/^(?:hint|warning|usage|remote):/.test(line) || (line === "" && !/^(?: {4}|\t)/.test(lines[i + 1] ?? ""))) within = false;
    if (within) told.push(start ? start[1]! : line);
  }
  // A hook tells its reasons in whatever form it likes.
  if (told.length && code !== "HOOK_REJECTED") return told.join("\n");
  const rest = stderr.split("\n").filter((l) => !/^(?:hint|warning):/.test(l)).join("\n").replace(/^(?:error|fatal): /gm, "").trim();
  // Some results are told where the output goes, in the last line.
  return rest || (code !== null && code !== "FATAL" && stdout.trim().split("\n").at(-1)) || `git ${args[0] ?? ""} exited with status ${exitCode}`;
}
