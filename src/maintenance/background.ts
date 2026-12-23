import { childEnv } from "../cli/main.js";
import type { Context } from "../context.js";
import type { BStr } from "../util/bytes.js";

/** Leave the rest of the work to a process that outlives us: `git <args>` in our directory. False when that is not possible. */
export function continueInBackground(ctx: Context, args: readonly BStr[]): boolean {
  const { processes } = ctx.platform;
  if (!processes) return false;
  // Whoever started us may wait for the descriptors to be closed to learn when all is done.
  const child = processes.spawn(["git", "-C", ctx.cwd, ...args], {
    cwd: "/", env: childEnv(ctx), stdin: "ignore", stdout: "ignore", stderr: "ignore", detached: true, passOn: true,
  });
  child.wait().catch(() => {});
  return child.pid > 0;
}
