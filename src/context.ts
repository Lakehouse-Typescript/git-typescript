import type { Callbacks, CredentialCallback, ProgressCallback, RemoteMessageCallback } from "./api/callbacks.js";
import type { ReceivedUpdate } from "./api/http.js";
import { execPath } from "./cli/install.js";
import type { ConfigEnvironment } from "./config/config.js";
import type { ByteSource, FileSystem, Platform, SpawnOptions, SpawnResult, StdioSpec } from "./platform/types.js";
import { concat, fromText, type BStr } from "./util/bytes.js";
import { clockFor, type Clock } from "./util/date.js";
import { fatal, GitError, strerror, type GitErrorCode } from "./util/errors.js";
import { Input, MemoryOutput, type Output } from "./util/io.js";
import { resolve } from "./util/paths.js";
import { isProgram } from "./util/fsutil.js";
import { shellArgv, shQuotePretty } from "./util/quote.js";
import { finish, type Steps } from "./util/steps.js";
import { Trace, type ChildTrace } from "./util/trace.js";
import { unlessStopped } from "./util/until.js";

export type Env = Record<string, BStr>;

export interface ContextInit extends Callbacks {
  /** Told what a push has changed here. */
  onReceived?: ((updates: ReceivedUpdate[]) => void) | undefined;
  platform: Platform;
  /** Environment variables, as byte strings. */
  env?: Env;
  /** Null when the directory we were started in is gone; commands that need one fail then. */
  cwd: BStr | null;
  stdin?: Input;
  stdout?: Output;
  stderr?: Output;
}

/**
 * The surroundings of one git invocation. Nothing in the library reads
 * process-wide state, so many of these can live side by side.
 */
/** Variables to set in the environment of a program; undefined takes one away. */
export type EnvChange = Record<string, BStr | undefined>;

/** How to run a program, and how to name it in traces; null keeps it out of them. */
export type RunOptions = SpawnOptions & { traceAs?: { cls?: string; hook?: string; env?: EnvChange } | null };

/** Milliseconds that long work may take at a time while others in the program wait. */
const SLICE = 25;

export class Context implements ConfigEnvironment {
  readonly platform: Platform;
  readonly fs: FileSystem;
  env: Env;
  private place: BStr | null;
  /** Where the user is. Unlike `cwd` it does not follow -C, and it should not be taken away. */
  readonly startDir: BStr;
  stdin: Input;
  stdout: Output;
  stderr: Output;
  programName = "git";
  readonly clock: Clock;
  readonly trace: Trace;
  readonly onCredential: CredentialCallback | null;
  onProgress: ProgressCallback | null;
  readonly onRemoteMessage: RemoteMessageCallback | null;
  readonly onReceived: ((updates: ReceivedUpdate[]) => void) | null;
  /** What went wrong, for callers that want more than messages. Everything derived from this invocation shares it. */
  private readonly trouble: { error: Error | null; code: GitErrorCode | null } = { error: null, code: null };
  /** Hooks that cannot run, for which one hint is enough. */
  readonly ignoredHooks = new Set<BStr>();
  /** Work to do when the invocation ends, e.g. removing lock files. */
  private readonly atExit: (() => unknown)[] = [];
  /** Clean-up that takes its time, such as hanging up. */
  readonly leaving: Promise<unknown>[] = [];
  /** What keeps files open from one use to the next. */
  private readonly held = new Set<{ close(): void }>();
  /** The pager that shows our output. `leave` lets the user finish reading. */
  pager: { leave: (() => Promise<void>) | null } = { leave: null };

  constructor(init: ContextInit) {
    this.platform = init.platform;
    this.fs = init.platform.fs;
    this.env = { ...(init.env ?? {}) };
    this.place = init.cwd;
    this.startDir = init.cwd ?? "";
    this.stdin = init.stdin ?? Input.fromBytes(new Uint8Array(0));
    this.stdout = init.stdout ?? new MemoryOutput();
    this.stderr = init.stderr ?? new MemoryOutput();
    // Read through `this`, so that later changes to env.TZ count.
    this.clock = {
      now: () => clockFor(this.platform, this.env).now(),
      offset: (t) => clockFor(this.platform, this.env).offset(t),
    };
    this.trace = new Trace(this);
    const ask = init.onCredential;
    this.onCredential = ask ? async (about) => unlessStopped(init.platform.stop, Promise.resolve(ask(about))) : null;
    this.onProgress = init.onProgress ?? null;
    this.onRemoteMessage = init.onRemoteMessage ?? null;
    this.onReceived = init.onReceived ?? null;
  }

  get cwd(): BStr {
    if (this.place === null) throw fatal("Unable to read current working directory: No such file or directory");
    return this.place;
  }
  set cwd(dir: BStr) {
    this.place = dir;
  }

  /** Bring what was written to an open file onto the disk. */
  sync(fd: number): void {
    this.trace.count("fsync", "hardware-flush");
    this.fs.fsync(fd);
  }

  /** The same invocation seen from another directory or with other variables; output, traces and clean-up are shared. */
  derive(o: { cwd?: BStr; env?: Env; stdin?: Input; stdout?: Output; stderr?: Output; onProgress?: null }): Context {
    const c = Object.create(this) as Context;
    c.env = { ...(o.env ?? this.env) };
    if (o.cwd !== undefined) c.cwd = o.cwd;
    if (o.stdin) c.stdin = o.stdin;
    if (o.stdout) c.stdout = o.stdout;
    if (o.stderr) c.stderr = o.stderr;
    if (o.onProgress === null) c.onProgress = null;
    return c;
  }

  home(): BStr | null {
    return this.env["HOME"] ?? null;
  }
  /** A file below the user's git configuration directory; null when nothing says where that is. */
  xdgConfig(file: BStr): BStr | null {
    const base = this.env["XDG_CONFIG_HOME"];
    if (base) return `${base}/git/${file}`;
    const home = this.home();
    return home === null ? null : `${home.replace(/\/$/, "")}/.config/git/${file}`;
  }
  homeOf(user: BStr): BStr | null {
    return this.platform.homeOf(user);
  }
  hostname(): BStr {
    return fromText(this.platform.hostname());
  }

  /** Absolute form of a path given by the user. */
  abs(p: BStr): BStr {
    // Without a name there is nothing, not even here.
    return p === "" ? p : resolve(p.startsWith("/") ? "/" : this.cwd, p);
  }

  // ---- failures

  /** The error that ended the command. */
  get lastError(): Error | null {
    return this.trouble.error;
  }
  set lastError(e: Error | null) {
    this.trouble.error = e;
  }
  /** For a failure that is told in words of its own instead of being thrown: what kind it is, should the command end with one. */
  because(code: GitErrorCode): void {
    this.trouble.code = code;
  }
  /** What kind of failure this was, as exactly as anybody said. */
  get failure(): GitErrorCode | null {
    const { error, code } = this.trouble;
    const thrown = error instanceof GitError ? error.code : null;
    return thrown === null || thrown === "FATAL" ? (code ?? thrown) : thrown;
  }

  // ---- messages

  out(s: BStr): void {
    this.stdout.write(s);
  }
  err(s: BStr): void {
    this.stderr.write(s);
  }
  /** Control characters could mess up the terminal. */
  report(prefix: string, msg: BStr): void {
    const end = msg.indexOf("\0");
    const text = (end < 0 ? msg : msg.slice(0, end)).replace(/[\x01-\x08\x0b-\x1f\x7f]/g, "?");
    this.stderr.write(`${prefix}${text}\n`);
  }
  warning(msg: BStr): void {
    this.trace.error(msg);
    this.report("warning: ", msg);
  }
  /** `code` says what kind of failure it is, see `because`. */
  error(msg: BStr, code?: GitErrorCode): void {
    if (code) this.because(code);
    this.trace.error(msg);
    this.report("error: ", msg);
  }
  /** Say why a program could not be started. */
  cannotRun(program: BStr, code: string): void {
    const why = strerror({ code });
    if (program.includes("/")) this.report("fatal: ", `cannot exec '${program}': ${why}`);
    else this.error(`cannot run ${program}: ${why}`);
  }
  /** Whether locks come with a file that names our process: core.lockfilePid. */
  signLocks: (() => boolean) | null = null;
  /** Colors for hints, when the configuration asks for them. */
  hintColor: (() => BStr) | null = null;
  hint(msg: BStr): void {
    const on = this.hintColor?.() ?? "";
    const off = on === "" ? "" : "\x1b[m";
    for (const l of msg.replace(/\n$/, "").split("\n")) this.stderr.write(`${on}hint:${l === "" ? "" : " " + l}${off}\n`);
  }

  // ---- child processes

  /** Run to completion. Our own buffered output is written first so that the order is right. */
  run(argv: readonly BStr[], opts: RunOptions = {}): SpawnResult {
    const p = this.platform.processes;
    if (!p) throw fatal(`cannot run ${argv[0]}: this platform has no processes`, "UNSUPPORTED");
    this.stdout.flush();
    this.stderr.flush();
    const t = opts.traceAs === null ? null : this.traceChild(argv, { shell: opts.shell, name: opts.argv0, ...opts.traceAs });
    const out = opts.stdout ?? "pipe";
    const err = opts.stderr ?? "inherit";
    const r = p.runSync(argv, {
      cwd: this.place ?? undefined,
      env: this.env,
      ...opts,
      stdin: this.inputFor(opts.stdin),
      stdout: out === "inherit" ? (this.stdout.fd !== null ? { fd: this.stdout.fd } : "pipe") : out,
      stderr: err === "inherit" ? (this.stderr.fd !== null ? { fd: this.stderr.fd } : "pipe") : err,
    });
    t?.exit(r.pid ?? 0, r.status);
    if (out === "inherit" && this.stdout.fd === null) this.stdout.write(r.stdout);
    if (err === "inherit" && this.stderr.fd === null) this.stderr.write(r.stderr);
    return r;
  }

  private inputFor(how: RunOptions["stdin"] = "ignore"): Exclude<RunOptions["stdin"], undefined> {
    if (how !== "inherit") return how;
    return this.stdin.fd !== null ? { fd: this.stdin.fd } : this.stdin.readAll();
  }

  /**
   * Like `run`, but a signal that ends us meanwhile is heard, and our locks go away. A program that we are only a
   * part of goes on with other things, and can call us off.
   */
  async runOpen(argv: readonly BStr[], opts: RunOptions = {}): Promise<SpawnResult> {
    const { fd } = this.stderr;
    if (this.platform.processes && fd === null) return this.runAside(argv, opts);
    if (!this.platform.processes || fd === null || (opts.stdout ?? "pipe") === "pipe" || opts.stdout === "inherit") return this.run(argv, opts);
    this.stdout.flush();
    this.stderr.flush();
    const t = opts.traceAs === null ? null : this.traceChild(argv, { shell: opts.shell, ...opts.traceAs });
    const none = { stdout: new Uint8Array(0), stderr: new Uint8Array(0) };
    await this.platform.openEars?.();
    try {
      const child = this.platform.processes.spawn(argv, { cwd: this.place ?? undefined, env: this.env, ...opts, stdin: opts.stdin ?? "ignore", stderr: { fd } });
      const r = await child.wait();
      t?.exit(child.pid, r.status);
      return { ...r, ...none, pid: child.pid };
    } catch (e) {
      t?.exit(0, -1);
      return { status: -1, signal: null, ...none, pid: 0, error: (e as { code?: string }).code ?? "ENOENT" };
    }
  }

  private async runAside(argv: readonly BStr[], opts: RunOptions): Promise<SpawnResult> {
    const { platform } = this;
    const t = opts.traceAs === null ? null : this.traceChild(argv, { shell: opts.shell, name: opts.argv0, ...opts.traceAs });
    const collect = (how: StdioSpec, ours: Output): { spec: StdioSpec; parts: Uint8Array[]; take: (b: Uint8Array) => void } => {
      const parts: Uint8Array[] = [];
      const direct = how === "inherit";
      return { spec: !direct ? how : ours.fd !== null ? { fd: ours.fd } : "pipe", parts, take: (b) => void (direct ? ours.write(b) : parts.push(b)) };
    };
    const out = collect(opts.stdout ?? "pipe", this.stdout);
    const err = collect(opts.stderr ?? "inherit", this.stderr);
    const read = async (from: ByteSource | null, take: (b: Uint8Array) => void): Promise<void> => {
      for (let b = await from?.read(); b; b = await from?.read()) take(b);
    };
    try {
      const child = platform.processes!.spawn(argv, { cwd: this.place ?? undefined, env: this.env, ...opts, stdin: this.inputFor(opts.stdin), stdout: out.spec, stderr: err.spec });
      const [r] = await Promise.all([child.wait(), read(child.stdout, out.take), read(child.stderr, err.take)]);
      t?.exit(child.pid, r.status);
      platform.stop?.throwIfAborted();
      return { ...r, stdout: concat(out.parts), stderr: concat(err.parts), pid: child.pid };
    } catch (e) {
      platform.stop?.throwIfAborted();
      t?.exit(0, -1);
      const { code } = e as { code?: string };
      if (code === undefined) throw e;
      return { status: -1, signal: null, stdout: concat(out.parts), stderr: concat(err.parts), pid: 0, error: code };
    }
  }

  /** Run a program that the user works with, an editor for example. When we are ended meanwhile, our locks go away. */
  async runForUser(argv: readonly BStr[], opts: SpawnOptions & { traceAs?: { cls?: string } } = {}): Promise<{ status: number; signal: string | null; error?: string }> {
    const { platform } = this;
    if (this.stderr.fd === null) return this.runOpen(argv, { stdin: "inherit", stdout: "inherit", ...opts });
    if (!platform.onDeath || this.stdin.fd === null || this.stdout.fd === null || this.stderr.fd === null) {
      return this.run(argv, { stdin: "inherit", stdout: "inherit", stderr: "inherit", ...opts });
    }
    this.stdout.flush();
    this.stderr.flush();
    const t = this.traceChild(argv, { shell: opts.shell, ...opts.traceAs });
    await platform.openEars?.();
    const undo = platform.onDeath(() => this.runExitHandlers());
    try {
      const child = platform.processes!.spawn(argv, {
        cwd: this.place ?? undefined,
        env: this.env,
        stdin: { fd: this.stdin.fd },
        stdout: { fd: this.stdout.fd },
        stderr: { fd: this.stderr.fd },
        ...opts,
      });
      const r = await child.wait();
      t.exit(child.pid, r.status);
      this.tellDeath(argv[0]!, r);
      return r;
    } catch (e) {
      t.exit(0, -1);
      return { status: -1, signal: null, error: (e as { code?: string }).code ?? "ENOENT" };
    } finally {
      await undo();
    }
  }
  /** Say what ended a program, unless it was the user. */
  tellDeath(program: BStr, r: { status: number; signal: string | null }): void {
    if (r.signal !== null && r.signal !== "SIGINT" && r.signal !== "SIGQUIT") this.error(`${program} died of signal ${r.status - 128}`);
  }

  /** Announce a child process in the traces. */
  traceChild(argv: readonly BStr[], o: { cls?: string; name?: BStr; shell?: boolean; hook?: string; env?: EnvChange; cwd?: BStr } = {}): ChildTrace {
    const [program, ...args] = argv as [BStr, ...BStr[]];
    const shown = [o.name ?? program, ...args];
    if (this.trace.enabled("")) {
      const cd = o.cwd === undefined ? "" : ` cd ${shQuotePretty(o.cwd)};`;
      this.trace.argv("", "run_command", shown, cd + this.shownChange(o.env ?? {}));
      const started = o.shell ? shellArgv(argv) : argv;
      const path = this.programPath(started[0]!);
      if (path !== null) this.trace.argv("", "start_command", [path, ...started.slice(1)]);
    }
    return this.trace.child(shown, o);
  }

  /** The file that runs when a program is called by this name. */
  programPath(name: BStr): BStr | null {
    if (name.includes("/")) return name;
    if (name === "git") return `${execPath(this)}/git`;
    const dirs = (this.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin").split(":");
    return dirs.map((d) => `${d || "."}/${name}`).find((p) => isProgram(this.fs, this.abs(p))) ?? null;
  }

  /** What differs from our own environment, for the traces. */
  private shownChange(env: EnvChange): BStr {
    const gone = Object.keys(env).filter((k) => env[k] === undefined && this.env[k] !== undefined).sort();
    const set = Object.entries(env).filter(([k, v]) => v !== undefined && v !== this.env[k]);
    return (gone.length ? ` unset ${gone.join(" ")};` : "") + set.map(([k, v]) => ` ${k}=${shQuotePretty(v!)}`).join("");
  }

  get canSpawn(): boolean {
    return this.platform.processes !== undefined;
  }

  // ---- long work

  private breathed = 0;
  /**
   * To be called between the steps of long work, as in `await ctx.breathe()`. Now and then it lets the rest of the
   * program have its turn. Throws when the work is not wanted any more. `now` does not wait for the next turn.
   */
  breathe(now = false): Promise<void> | undefined {
    const { stop } = this.platform;
    if (!stop) return undefined;
    const time = this.platform.now();
    if (!now && time - this.breathed < SLICE) return undefined;
    const turn = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
    // What is waiting to be heard comes between two timers.
    return turn().then(turn).then(() => {
      this.breathed = this.platform.now();
      stop.throwIfAborted();
    });
  }
  async inSteps<T>(work: Steps<T>): Promise<T> {
    if (!this.platform.stop) return finish(work);
    try {
      for (;;) {
        const r = work.next();
        if (r.done) return r.value;
        const pause = this.breathe();
        if (pause) await pause;
      }
    } finally {
      work.return(undefined as T);
    }
  }

  // ---- clean-up

  /** A promise that `f` returns goes to `leaving`; nobody has to wait for it. */
  onExit(f: () => unknown): () => void {
    this.atExit.push(f);
    return () => {
      const i = this.atExit.indexOf(f);
      if (i >= 0) this.atExit.splice(i, 1);
    };
  }
  runExitHandlers(): void {
    for (const f of this.atExit.splice(0).reverse()) {
      try {
        const more = f();
        if (more instanceof Promise) this.leaving.push(more.catch(() => {}));
      } catch {
        // clean-up must never hide the real outcome
      }
    }
  }

  /** Have something closed when the invocation is over. */
  hold(x: { close(): void }): void {
    this.held.add(x);
  }
  release(): void {
    for (const x of this.held) x.close();
    this.held.clear();
  }

  envBool(name: string, fallback: boolean): boolean {
    const v = this.env[name];
    if (v === undefined) return fallback;
    const l = v.toLowerCase();
    if (["true", "yes", "on"].includes(l) || /^-?[1-9]\d*$/.test(l)) return true;
    if (["false", "no", "off", "", "0"].includes(l)) return false;
    throw fatal(`bad boolean environment value '${v}' for '${name}'`, "CONFIG_INVALID");
  }
}
