import { GitError } from "../util/errors.js";
import type { CommandFn } from "./command.js";

const stubs = new WeakSet<CommandFn>();

/** Placeholder for a command whose code is still to come. */
export function stub(name: string): CommandFn {
  const f: CommandFn = () => {
    throw new GitError("UNSUPPORTED", `${name}: not available yet`);
  };
  stubs.add(f);
  return f;
}

export const isStub = (f: CommandFn): boolean => stubs.has(f);
