import type { Config } from "../config/config.js";
import type { Context } from "../context.js";
import type { SyncPipe } from "../platform/types.js";
import { unbin, type BStr } from "../util/bytes.js";
import { GitError, isErrno } from "../util/errors.js";
import { PipeClosed, type Output } from "../util/io.js";

export interface PagerHandle {
  finish(): Promise<void>;
}

/** The configured program to page through; "cat" when there should be none. */
export function pagerCommand(ctx: Context, config: Config, override: BStr | null = null): BStr {
  return (ctx.env["GIT_PAGER"] ?? override ?? config.get("core.pager") ?? ctx.env["PAGER"] ?? "less") || "cat";
}

/** Program to page through, or null when the output should go straight out. */
export function choosePager(ctx: Context, config: Config, override: BStr | null = null): BStr | null {
  if (!ctx.stdout.isTTY || !ctx.canSpawn) return null;
  const cmd = pagerCommand(ctx, config, override);
  return cmd === "cat" ? null : cmd;
}

class PipeOutput implements Output {
  private parts: BStr[] = [];
  private size = 0;
  /** Commands keep behaving as if they wrote to the terminal. */
  readonly isTTY = true;
  readonly paged = true;
  readonly fd: number | null;
  constructor(private readonly pipe: SyncPipe & { fd?: number }) {
    this.fd = pipe.fd ?? null;
  }
  write(data: BStr | Uint8Array): void {
    if (typeof data !== "string") {
      this.flush();
      this.put(data);
      return;
    }
    this.parts.push(data);
    this.size += data.length;
    if (this.size > 32768) this.flush();
  }
  flush(): void {
    if (!this.size) return;
    const b = unbin(this.parts.join(""));
    this.parts = [];
    this.size = 0;
    this.put(b);
  }
  private put(b: Uint8Array): void {
    try {
      this.pipe.write(b);
    } catch (e) {
      if (isErrno(e, "EPIPE", "EBADF")) throw new PipeClosed();
      throw e;
    }
  }
}

/** Send standard output through a pager until `finish`. */
export function startPager(ctx: Context, cmd: BStr): PagerHandle {
  const env: Record<string, BStr> = { ...ctx.env };
  env["LESS"] ??= "FRX";
  env["LV"] ??= "-c";
  ctx.env["GIT_PAGER_IN_USE"] = "true";
  const cols = ctx.platform.columns();
  if (ctx.env["COLUMNS"] === undefined && cols) ctx.env["COLUMNS"] = env["COLUMNS"] = String(cols);
  ctx.stdout.flush();
  ctx.trace.argv("", "run_command", [cmd]);
  const t = ctx.trace.child([cmd], { cls: "pager", shell: true });
  let pipe: SyncPipe;
  try {
    pipe = ctx.platform.processes!.openPipe([cmd], { cwd: ctx.cwd, env, shell: true, stdout: "inherit" });
  } catch {
    throw new GitError("FATAL", `unable to execute pager '${cmd}'`, { detail: `cannot run ${cmd}: No such file or directory` });
  }
  const out = new PipeOutput(pipe);
  ctx.stdout = out;
  return {
    async finish() {
      try {
        out.flush();
      } catch {
        // the user quit the pager early
      }
      pipe.end();
      const r = await pipe.wait();
      t.exit(pipe.pid, r);
    },
  };
}
