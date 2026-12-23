import { GitError } from "./errors.js";

/** Marks a shared entry point whose area has not landed yet. */
export function pending(what: string): never {
  throw new GitError("UNSUPPORTED", `${what} is not available yet`);
}
