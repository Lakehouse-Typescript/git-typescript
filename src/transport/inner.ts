import { childEnv } from "../cli/main.js";
import { runGit, type NestedOptions, type NestedResult } from "../cli/nested.js";
import { COMMANDS } from "../cli/registry.js";
import { isStub } from "../cli/stub.js";
import type { CommandFn } from "../cli/command.js";
import type { Context } from "../context.js";
import { bin, unbin, type BStr } from "../util/bytes.js";

/** Run a git command in this process, or as a program while it is still missing here. */
export async function innerGit(ctx: Context, args: readonly BStr[], o: NestedOptions = {}): Promise<NestedResult> {
  const name = args.find((a, i) => a[0] !== "-" && !["-C", "-c", "--git-dir", "--shallow-file"].includes(args[i - 1] ?? ""));
  const spec = name === undefined ? undefined : COMMANDS[name];
  const fn = spec && ((await spec.load()) as Record<string, CommandFn>)[spec.fn];
  if (fn && !isStub(fn) && name !== "rev-list") return runGit(ctx, args, o);
  const env = { ...childEnv(ctx) } as Record<string, BStr>;
  delete env["GIT_PREFIX"];
  for (const [k, v] of Object.entries(o.env ?? {})) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  const r = ctx.run(["git", ...args], {
    cwd: o.cwd ?? ctx.cwd,
    env,
    stdin: typeof o.stdin === "string" ? (o.stdin === "inherit" ? "inherit" : unbin(o.stdin)) : (o.stdin ?? "ignore"),
    stdout: o.stdout === "inherit" ? "inherit" : "pipe",
    stderr: (o.stderr ?? "inherit") === "inherit" ? "inherit" : "pipe",
    traceAs: { cls: o.cls },
  });
  if (typeof o.stdout === "object") o.stdout.write(r.stdout);
  if (typeof o.stderr === "object") o.stderr.write(r.stderr);
  return { status: r.status, stdout: bin(r.stdout), stderr: bin(r.stderr) };
}
