import type { Context } from "../context.js";
import type { SyncPipe } from "../platform/types.js";
import { bin, concat, unbin, type BStr } from "../util/bytes.js";
import { fatal, GitError } from "../util/errors.js";

const FLUSH = unbin("0000");
function pkt(data: Uint8Array): Uint8Array {
  return concat([unbin((data.length + 4).toString(16).padStart(4, "0")), data]);
}

/** What went wrong while a filter was started. */
class FilterProblem extends Error {
  constructor(readonly lines: readonly BStr[]) {
    super(lines.join("; "));
  }
}

/** A filter program that handles many files. */
export class FilterProcess {
  readonly caps = new Set<string>();
  constructor(
    readonly pipe: SyncPipe,
    readonly cmd: BStr,
  ) {}
  private packet(): Uint8Array | null {
    const h = this.pipe.read(4);
    if (h.length < 4) throw new Error("the filter ended unexpectedly");
    const n = parseInt(bin(h), 16);
    if (n === 0) return null;
    if (Number.isNaN(n) || n < 4) throw new Error("bad packet from filter");
    const b = this.pipe.read(n - 4);
    if (b.length < n - 4) throw new Error("the filter ended unexpectedly");
    return b;
  }
  lines(): BStr[] {
    const out: BStr[] = [];
    for (let p = this.packet(); p; p = this.packet()) out.push(bin(p).replace(/\n$/, ""));
    return out;
  }
  send(lines: BStr[]): void {
    this.pipe.write(concat([...lines.map((l) => pkt(unbin(l + "\n"))), FLUSH]));
  }
  sendContent(data: Uint8Array): void {
    for (let at = 0; at < data.length; at += 65516) this.pipe.write(pkt(data.subarray(at, at + 65516)));
    this.pipe.write(FLUSH);
  }
  content(): Uint8Array {
    const parts: Uint8Array[] = [];
    for (let p = this.packet(); p; p = this.packet()) parts.push(p);
    return parts.length ? concat(parts) : new Uint8Array(0);
  }
  /** Read a list and give the last status in it, or what it was before. */
  status(before: BStr): BStr {
    let s = before;
    for (const l of this.lines()) if (l.startsWith("status=")) s = l.slice(7);
    return s;
  }
  private greet(what: string, lines: BStr[]): void {
    try {
      this.send(lines);
    } catch {
      throw new FilterProblem(["packet write with format failed", `Could not write ${what}`]);
    }
  }
  handshake(): void {
    this.greet("client identification", ["git-filter-client", "version=2"]);
    const line = (want: string, fits: (l: BStr) => boolean): BStr => {
      let p: Uint8Array | null;
      try {
        p = this.packet();
      } catch {
        throw new FilterProblem([`could not read greeting from subprocess '${this.cmd}'`]);
      }
      const l = p === null ? "<flush packet>" : bin(p).replace(/\n$/, "");
      if (!fits(l)) throw new FilterProblem([`Unexpected line '${l}', expected ${want}`]);
      return l;
    };
    line("git-filter-server", (l) => l === "git-filter-server");
    const version = line("version", (l) => l.startsWith("version=")).slice(8);
    if (version !== "2") throw new FilterProblem([`Version ${version} not supported`]);
    const more = this.packet();
    if (more !== null) throw new FilterProblem([`Unexpected line '${bin(more).replace(/\n$/, "")}', expected flush`]);
    this.greet("requested capability", ["capability=clean", "capability=smudge", "capability=delay"]);
    const seen: BStr[] = [];
    try {
      for (let p = this.packet(); p; p = this.packet()) seen.push(bin(p).replace(/\n$/, ""));
    } catch {
      throw new FilterProblem([`could not read capabilities from subprocess '${this.cmd}'`]);
    }
    for (const l of seen) {
      const cap = l.slice(11);
      if (!l.startsWith("capability=")) continue;
      if (!["clean", "smudge", "delay"].includes(cap)) throw fatal(`subprocess '${this.cmd}' requested unsupported capability '${cap}'`);
      this.caps.add(cap);
    }
  }
}

const pools = new WeakMap<Context, Map<BStr, FilterPool>>();

/** The filter programs running for one directory; they are started once and end with our command. */
export class FilterPool {
  private readonly running = new Map<BStr, FilterProcess>();
  private constructor(
    private readonly ctx: Context,
    private readonly cwd: BStr,
  ) {
    ctx.onExit(() => this.close());
  }
  static of(ctx: Context, cwd: BStr): FilterPool {
    let m = pools.get(ctx);
    if (!m) pools.set(ctx, (m = new Map()));
    let p = m.get(cwd);
    if (!p) m.set(cwd, (p = new FilterPool(ctx, cwd)));
    return p;
  }

  /** The program for a command, started when needed; null when that fails, which the next file tries again. */
  get(cmd: BStr): FilterProcess | null {
    const { ctx, cwd } = this;
    const known = this.running.get(cmd);
    if (known) return known;
    let f: FilterProcess | null = null;
    try {
      ctx.stdout.flush();
      f = new FilterProcess(ctx.platform.processes!.openPipe([cmd], { shell: true, env: ctx.env, cwd, ...(ctx.stderr.fd !== null ? { stderr: { fd: ctx.stderr.fd } } : {}) }), cmd);
      f.handshake();
      this.running.set(cmd, f);
      return f;
    } catch (e) {
      if (e instanceof GitError) throw e;
      if (e instanceof FilterProblem) for (const l of e.lines) ctx.error(l);
      if (f === null) {
        ctx.cannotRun(cmd, (e as { code?: string }).code ?? "ENOENT");
        ctx.error(`cannot fork to run subprocess '${cmd}'`);
      } else ctx.error(`initialization for subprocess '${cmd}' failed`);
      f?.pipe.kill();
      return null;
    }
  }

  /** Stop a program that does not keep to the rules; the next file starts it again. */
  discard(f: FilterProcess): void {
    this.ctx.error(`external filter '${f.cmd}' failed`);
    f.pipe.kill();
    this.running.delete(f.cmd);
  }

  private close(): void {
    for (const f of this.running.values()) {
      f.pipe.end();
      // Filters may have something to finish; we are not done before they are.
      while (f.pipe.read(4096).length);
    }
    this.running.clear();
  }
}
