import { Context, type ContextInit, type Env } from "../context.js";
import { bin, unbin, type BStr } from "../util/bytes.js";
import { Input, MemoryOutput, type Output } from "../util/io.js";
import { main } from "./main.js";

export interface NestedOptions {
  cwd?: BStr;
  /** Added to the environment; undefined removes a variable. */
  env?: Record<string, BStr | undefined>;
  stdin?: BStr | Uint8Array | "inherit";
  /** "inherit" writes where the caller writes; "pipe" (default) collects. */
  stdout?: "inherit" | "pipe" | "ignore" | Output;
  stderr?: "inherit" | "pipe" | "ignore" | Output;
  cls?: string;
  /** What the traces say about the directory and changes to the environment. */
  shown?: { cwd?: BStr; env?: Record<string, BStr | undefined> };
  /** Hears about progress instead of whoever listens to the caller. */
  onProgress?: ContextInit["onProgress"];
}
export interface NestedResult {
  status: number;
  stdout: BStr;
  stderr: BStr;
}

/**
 * Run another git command the way a child process would, without starting one:
 * `await runGit(ctx, ["repack", "-d"], { stdout: "inherit" })`. It gets its own
 * environment, directory and repository, so close or reopen yours if it changes
 * things you have cached.
 */
export async function runGit(ctx: Context, args: readonly BStr[], o: NestedOptions = {}): Promise<NestedResult> {
  const env: Env = { ...ctx.env };
  delete env["GIT_PREFIX"];
  for (const [k, v] of Object.entries(o.env ?? {})) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  const out = new MemoryOutput();
  const err = new MemoryOutput();
  const pick = (how: NestedOptions["stdout"], own: Output, mine: Output): Output => (how === "inherit" ? own : how === undefined || typeof how === "string" ? mine : how);
  const t = ctx.traceChild(["git", ...args], { cls: o.cls, ...o.shown });
  const child = new Context({
    platform: ctx.platform,
    env,
    cwd: o.cwd ?? ctx.cwd,
    stdin: o.stdin === "inherit" ? ctx.stdin : Input.fromBytes(typeof o.stdin === "string" ? unbin(o.stdin) : (o.stdin ?? new Uint8Array(0))),
    stdout: pick(o.stdout, ctx.stdout, out),
    stderr: pick(o.stderr ?? "inherit", ctx.stderr, err),
    onCredential: ctx.onCredential ?? undefined,
    onProgress: o.onProgress ?? ctx.onProgress ?? undefined,
    onRemoteMessage: ctx.onRemoteMessage ?? undefined,
    onReceived: ctx.onReceived ?? undefined,
  });
  child.trace.ancestry = () => ["git", ...ctx.trace.ancestry()];
  child.pager = ctx.pager;
  // It may have locks and the like when we are ended.
  const forget = ctx.onExit(() => child.runExitHandlers());
  const status = await main(child, ["git", ...args]);
  forget();
  ctx.leaving.push(...child.leaving);
  t.exit(ctx.platform.pid(), status);
  if (child.lastError) ctx.lastError = child.lastError;
  if (status !== 0 && child.failure) ctx.because(child.failure);
  return { status, stdout: o.stdout === "ignore" ? "" : bin(out.bytes()), stderr: o.stderr === "ignore" ? "" : bin(err.bytes()) };
}
