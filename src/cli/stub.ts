import { GitError } from "../util/errors.js";
import type { CommandFn } from "./command.js";

/** Placeholder for a command whose code is still to come. */
export function stub(name: string): CommandFn {
  return () => {
    throw new GitError("UNSUPPORTED", `${name}: not available yet`);
  };
}
