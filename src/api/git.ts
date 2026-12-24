import { addConfigParameter } from "../cli/main.js";
import type { Context, Env } from "../context.js";
import type { Platform } from "../platform/types.js";
import { bin, fromText, textBytes, toText, type BStr } from "../util/bytes.js";
import { resolve } from "../util/paths.js";
import type { CredentialCallback, ProgressCallback } from "./callbacks.js";
import { GitCommandError } from "./command-error.js";
import type { HttpHandler, HttpHandlerOptions } from "./http.js";
import { Repo } from "./repo.js";
import { runTask, taskContext } from "./runner.js";
import type { Listeners, Task, Threads } from "./task.js";
import type { CommandResult, Person } from "./types.js";

export interface GitOptions {
  /** Directory that relative paths start from. */
  cwd?: string;
  /** Environment for git and the programs it starts. In Node.js the process environment by default. */
  env?: Record<string, string | undefined>;
  /** Settings applied to every call, as with `git -c`. */
  config?: Record<string, string | number | boolean>;
  /** Identity for new commits. It wins over settings and over variables of the process; `env` can still change it. */
  author?: Person;
  /** Asked for a login before the configured credential helpers. Null goes on to these. */
  onCredential?: CredentialCallback;
  /** Told how far long work has come. */
  onProgress?: ProgressCallback;
}
export interface Stoppable {
  /**
   * Calls the command off where it waits for a network or a program. It tidies up, and the promise rejects with
   * the reason of the signal.
   */
  signal?: AbortSignal;
}
export interface RunOptions extends Stoppable {
  cwd?: string;
  env?: Record<string, string | undefined>;
  stdin?: string | Uint8Array;
  /** Statuses that are answers rather than failures. Default [0]. */
  accept?: readonly number[] | "any";
}

export interface InitOptions {
  bare?: boolean;
  initialBranch?: string;
  objectFormat?: "sha1" | "sha256";
  refFormat?: "files" | "reftable";
  /** Copy hooks and other starter files from here. */
  template?: string;
}
export interface CloneOptions extends Stoppable {
  branch?: string;
  bare?: boolean;
  mirror?: boolean;
  depth?: number;
  singleBranch?: boolean;
  /** Leave the work tree empty. */
  noCheckout?: boolean;
  recurseSubmodules?: boolean;
  /** Partial clone, e.g. "blob:none". */
  filter?: string;
  /** Name for the remote; "origin" by default. */
  origin?: string;
}

/** Entry point: opens, creates and clones repositories, and runs any git command. */
export class Git {
  constructor(platform: Platform, options?: GitOptions, baseEnv?: () => Record<string, string>);
  /** @internal */
  constructor(platform: Platform, options?: GitOptions, baseEnv?: () => Env, threads?: Threads | null);
  constructor(
    readonly platform: Platform,
    readonly options: GitOptions = {},
    private readonly baseEnv: () => Env = () => ({}),
    private readonly threads: Threads | null = null,
  ) {}

  /** The same settings with some of them changed. */
  with(o: GitOptions): Git {
    return new Git(this.platform, { ...this.options, ...o, env: { ...this.options.env, ...o.env }, config: { ...this.options.config, ...o.config } }, this.baseEnv, this.threads);
  }

  private environment(extra: RunOptions["env"]): Env {
    const env: Env = { ...this.baseEnv() };
    const who = this.options.author;
    if (who) {
      env["GIT_AUTHOR_NAME"] = env["GIT_COMMITTER_NAME"] = fromText(who.name);
      env["GIT_AUTHOR_EMAIL"] = env["GIT_COMMITTER_EMAIL"] = fromText(who.email);
    }
    // Nobody sits here to type into an editor, whichever one the user has set up for a terminal.
    const mine = { ...this.options.env, ...extra };
    const named = Object.keys(this.options.config ?? {}).map((k) => k.toLowerCase());
    if (["GIT_EDITOR", "VISUAL", "EDITOR"].every((k) => !(k in mine)) && !named.includes("core.editor")) env["GIT_EDITOR"] = ":";
    if (!("GIT_SEQUENCE_EDITOR" in mine) && !named.includes("sequence.editor")) env["GIT_SEQUENCE_EDITOR"] = ":";
    for (const from of [this.options.env, extra]) {
      for (const [k, v] of Object.entries(from ?? {})) {
        if (v === undefined) delete env[fromText(k)];
        else env[fromText(k)] = fromText(v);
      }
    }
    // Answers are parsed or shown by the caller, so keep them plain and never wait for a person.
    env["GIT_TERMINAL_PROMPT"] ??= "0";
    env["GIT_PAGER"] ??= "cat";
    env["TERM"] ??= "dumb";
    return env;
  }

  private task(argv: BStr[], o: RunOptions): Task {
    return {
      argv,
      env: this.environment(o.env),
      cwd: fromText(o.cwd ?? this.options.cwd ?? "/"),
      stdin: typeof o.stdin === "string" ? textBytes(o.stdin) : (o.stdin ?? new Uint8Array(0)),
    };
  }
  private listeners({ signal }: Stoppable): Listeners {
    const { onCredential, onProgress } = this.options;
    return { ...(onCredential ? { onCredential } : {}), ...(onProgress ? { onProgress } : {}), ...(signal ? { signal } : {}) };
  }
  /** @internal */
  context(o: RunOptions = {}): Context {
    return taskContext(this.platform, this.task([], o), this.listeners(o));
  }

  /**
   * Run a git command and collect its output:
   * `await git.run(["log", "--oneline", "-5"])`.
   */
  async run(args: readonly string[], o: RunOptions = {}): Promise<CommandResult> {
    const argv: BStr[] = ["git"];
    for (const [k, v] of Object.entries(this.options.config ?? {})) argv.push("-c", fromText(`${k}=${String(v)}`));
    argv.push(...args.map(fromText));
    o.signal?.throwIfAborted();
    const task = this.task(argv, o);
    const on = this.listeners(o);
    const r = await (this.threads ? this.threads.run(task, on) : runTask(this.platform, task, on));
    if (r.exitCode !== 0) o.signal?.throwIfAborted();
    const { exitCode, stdout: stdoutBytes } = r;
    const result: CommandResult = {
      exitCode,
      stdoutBytes,
      get stdout() {
        return toText(bin(stdoutBytes));
      },
      stderr: toText(r.stderr),
      code: exitCode === 0 ? null : (r.code ?? (exitCode === 129 ? "USAGE" : "FATAL")),
    };
    const ok = o.accept === "any" || (o.accept ?? [0]).includes(exitCode);
    if (!ok) throw new GitCommandError(args, result);
    return result;
  }

  private dir(path: string | undefined): string {
    const base = this.options.cwd ?? "/";
    return path === undefined ? base : toText(resolve(fromText(base), fromText(path)));
  }

  /** The repository that contains `path`. */
  async open(path?: string): Promise<Repo> {
    return Repo.open(this, this.dir(path));
  }
  async init(path?: string, o: InitOptions = {}): Promise<Repo> {
    const dir = this.dir(path);
    const args = ["init", "--quiet"];
    if (o.bare) args.push("--bare");
    if (o.initialBranch) args.push(`--initial-branch=${o.initialBranch}`);
    if (o.objectFormat) args.push(`--object-format=${o.objectFormat}`);
    if (o.refFormat) args.push(`--ref-format=${o.refFormat}`);
    if (o.template !== undefined) args.push(`--template=${o.template}`);
    await this.run([...args, "--", dir]);
    return Repo.open(this, dir);
  }
  async clone(url: string, path: string, o: CloneOptions = {}): Promise<Repo> {
    const dir = this.dir(path);
    const args = ["clone", "--quiet"];
    if (o.bare) args.push("--bare");
    if (o.mirror) args.push("--mirror");
    if (o.noCheckout) args.push("--no-checkout");
    if (o.recurseSubmodules) args.push("--recurse-submodules");
    if (o.singleBranch !== undefined) args.push(o.singleBranch ? "--single-branch" : "--no-single-branch");
    if (o.branch) args.push(`--branch=${o.branch}`);
    if (o.depth) args.push(`--depth=${o.depth}`);
    if (o.filter) args.push(`--filter=${o.filter}`);
    if (o.origin) args.push(`--origin=${o.origin}`);
    await this.run([...args, "--", url, dir], o.signal ? { signal: o.signal } : {});
    return Repo.open(this, dir);
  }
  /** Branches and tags of a remote repository. */
  async lsRemote(url: string, patterns: readonly string[] = []): Promise<{ name: string; oid: string }[]> {
    const { stdout } = await this.run(["ls-remote", "--quiet", "--", url, ...patterns]);
    return stdout.split("\n").filter(Boolean).map((l) => ({ oid: l.slice(0, l.indexOf("\t")), name: l.slice(l.indexOf("\t") + 1) }));
  }
  /**
   * A handler that serves the repositories below a directory to git clients, for
   * servers that speak in web requests: `const response = await handler(request)`.
   */
  httpHandler(o: HttpHandlerOptions): HttpHandler {
    let handler: Promise<HttpHandler> | null = null;
    const load = async (): Promise<HttpHandler> => {
      const { answerCall, httpHandler } = await import("../server/http-handler.js");
      const log = (text: string): void => o.log?.(text);
      const surroundings = (): Context => {
        const ctx = this.context();
        for (const [k, v] of Object.entries(this.options.config ?? {})) addConfigParameter(ctx, fromText(k), fromText(String(v)));
        return ctx;
      };
      return httpHandler(surroundings, (call, signal) => (this.threads ? this.threads.serve(call, { log, signal }) : answerCall(this.platform, call, { log, signal })), o);
    };
    return async (request) => (await (handler ??= load()))(request);
  }
  async version(): Promise<string> {
    return (await this.run(["version"])).stdout.trim();
  }
  /** Call off what the threads of `threads` are doing, and end them. They also end with the program, and start again when needed. */
  async close(): Promise<void> {
    await this.threads?.close();
  }
}
