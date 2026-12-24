import { parseBool, type Config } from "../config/config.js";
import type { Context } from "../context.js";
import type { SyncPipe } from "../platform/types.js";
import { unbin, type BStr } from "../util/bytes.js";
import { GitError, isErrno } from "../util/errors.js";
import { PipeClosed, type Output } from "../util/io.js";

interface Running {
  finish(): Promise<void>;
}

/** The configured program to page through; "cat" when there should be none. */
export function pagerCommand(ctx: Context, config: Config, override: BStr | null = null): BStr {
  return (ctx.env["GIT_PAGER"] ?? override ?? config.get("core.pager") ?? ctx.env["PAGER"] ?? "less") || "cat";
}

/** Program to page through, or null when the output should go straight out. */
export function choosePager(ctx: Context, config: Config, override: BStr | null = null): BStr | null {
  if (!ctx.stdout.isTTY || ctx.stdout.paged || !ctx.canSpawn) return null;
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

/** Messages on their way through the pager; they wait for nothing. */
class PipeMessages implements Output {
  readonly isTTY = false;
  readonly fd: number | null;
  constructor(private readonly pipe: SyncPipe & { fd?: number }) {
    this.fd = pipe.fd ?? null;
  }
  write(data: BStr | Uint8Array): void {
    try {
      this.pipe.write(typeof data === "string" ? unbin(data) : data);
    } catch (e) {
      if (!isErrno(e, "EPIPE", "EBADF")) throw e;
    }
  }
  flush(): void {}
}

/** Send what goes to the terminal through a pager until `finish`. */
function startPager(ctx: Context, cmd: BStr): Running {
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
  const { stdout, stderr } = ctx;
  const out = new PipeOutput(pipe);
  ctx.stdout = out;
  if (stderr.isTTY) ctx.stderr = new PipeMessages(pipe);
  ctx.pager.leave = async () => {
    pipe.end();
    await pipe.wait();
  };
  return {
    async finish() {
      try {
        out.flush();
      } catch {
        // the user quit the pager early
      }
      pipe.end();
      const r = await pipe.wait();
      ctx.pager.leave = null;
      t.exit(pipe.pid, r);
      ctx.stdout = stdout;
      ctx.stderr = stderr;
    },
  };
}

/** Show a text through the pager when there is a terminal, and go on once the user has left it. */
export async function showInPager(ctx: Context, config: Config, text: BStr): Promise<void> {
  const cmd = choosePager(ctx, config);
  const pager = cmd === null ? null : startPager(ctx, cmd);
  try {
    ctx.stdout.write(text);
  } catch (e) {
    if (!pager || !(e instanceof PipeClosed)) throw e;
  } finally {
    await pager?.finish();
  }
}

/** Whether, and through which program, the output of a command line is paged. */
export class Paging {
  private program: BStr | null = null;
  private running: Running | null = null;
  constructor(
    private readonly ctx: Context,
    /** What the user wants; null for what the settings or the command say. */
    public want: boolean | null = null,
  ) {}

  /** Follow pager.<name>, which is a boolean or the program to use. */
  consult(config: Config, name: BStr): void {
    if (this.want !== null) return;
    const e = config.entry(`pager.${name}`);
    if (!e) return;
    const v = e.value;
    this.want = v === null || parseBool(v) !== false;
    if (this.want && v !== null && parseBool(v) === null) this.program = v;
  }
  /** Start the pager, or keep programs we run from starting one. */
  apply(config: () => Config): void {
    if (this.want === false) this.ctx.env["GIT_PAGER"] = "cat";
    if (!this.want || this.running) return;
    const cmd = choosePager(this.ctx, config(), this.program);
    if (cmd !== null) this.running = startPager(this.ctx, cmd);
  }
  async end(): Promise<void> {
    await this.running?.finish();
    this.running = null;
  }
}
