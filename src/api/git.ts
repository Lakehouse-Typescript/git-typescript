/// <reference lib="esnext.disposable" preserve="true" />

import { addConfigParameter } from "../cli/main.js";
import type { Context, Env } from "../context.js";
import type { Platform } from "../platform/types.js";
import { fromText, textBytes, toText, type BStr } from "../util/bytes.js";
import { resolve } from "../util/paths.js";
import { count, list, nonempty } from "./args.js";
import type { Callbacks } from "./callbacks.js";
import { GitCommandError } from "./command-error.js";
import type { HttpHandler, HttpHandlerOptions } from "./http.js";
import { Repo } from "./repo.js";
import { runTask, taskContext } from "./runner.js";
import type { Listeners, Task, Threads } from "./task.js";
import { given } from "./options.js";
import { Result } from "./result.js";
import type { CommandResult, Person } from "./types.js";

export interface GitOptions extends Callbacks {
  /** Directory that relative paths start from. */
  cwd?: string | undefined;
  /** Environment for git and the programs it starts. In Node.js the process environment by default. */
  env?: Record<string, string | undefined> | undefined;
  /** Settings applied to every call, as with `git -c`. */
  config?: Record<string, string | number | boolean> | undefined;
  /** Identity for new commits. It wins over settings and over variables of the process; `env` can still change it. */
  author?: Person | undefined;
}
export interface Stoppable {
  /**
   * Calls the command off where it waits for a network, a program or its turn. It tidies up, and the promise rejects
   * with the reason of the signal.
   */
  signal?: AbortSignal | undefined;
}
export interface RunOptions extends Stoppable {
  /** Another directory to run in. */
  cwd?: string | undefined;
  /** Added to the environment; undefined takes a variable away. */
  env?: Record<string, string | undefined> | undefined;
  stdin?: string | Uint8Array | undefined;
  /** Statuses that are answers rather than failures. Default [0]. */
  accept?: readonly number[] | "any" | undefined;
}

export interface InitOptions {
  bare?: boolean | undefined;
  initialBranch?: string | undefined;
  objectFormat?: "sha1" | "sha256" | undefined;
  refFormat?: "files" | "reftable" | undefined;
  /** Copy hooks and other starter files from here. */
  template?: string | undefined;
}
export interface CloneOptions extends Stoppable {
  branch?: string | undefined;
  bare?: boolean | undefined;
  mirror?: boolean | undefined;
  depth?: number | undefined;
  singleBranch?: boolean | undefined;
  /** Leave the work tree empty. */
  noCheckout?: boolean | undefined;
  recurseSubmodules?: boolean | undefined;
  /** Partial clone, e.g. "blob:none". */
  filter?: string | undefined;
  /** Name for the remote; "origin" by default. */
  origin?: string | undefined;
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
    return new Git(this.platform, { ...this.options, ...given(o), cwd: this.dir(o.cwd), env: { ...this.options.env, ...o.env }, config: { ...this.options.config, ...o.config } }, this.baseEnv, this.threads);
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

  private task(argv: BStr[], { env, cwd, stdin }: RunOptions): Task {
    if (typeof stdin === "string") stdin = textBytes(stdin);
    // Posting to a worker already copies ordinary buffers. Shared memory and local reads need a snapshot.
    else if (stdin && (!this.threads || !(stdin.buffer instanceof ArrayBuffer))) stdin = new Uint8Array(stdin);
    return { argv, env: this.environment(env), cwd: fromText(this.dir(cwd)), stdin: stdin ?? new Uint8Array(0) };
  }
  /** The surroundings of a call that looks into a repository itself. @internal */
  context(o: RunOptions = {}): Context {
    const ctx = taskContext(this.platform, this.task([], o), { signal: new AbortController().signal });
    for (const [k, v] of Object.entries(this.options.config ?? {})) addConfigParameter(ctx, fromText(k), fromText(String(v)));
    return ctx;
  }

  /** Listeners that hand on what the caller listens to. The first error one of them throws calls the work off. */
  private listeners(stop: AbortController): Callbacks {
    const { onCredential, onProgress, onRemoteMessage } = this.options;
    const guard = <A, R>(f: ((a: A) => R) | undefined): ((a: A) => R) | undefined =>
      f && ((a) => {
        const failed = (e: unknown): never => {
          stop.abort(e);
          throw e;
        };
        try {
          const r = f(a);
          return r instanceof Promise ? (r.catch(failed) as R) : r;
        } catch (e) {
          return failed(e);
        }
      });
    return { onCredential: guard(onCredential), onProgress: guard(onProgress), onRemoteMessage: guard(onRemoteMessage) };
  }

  private async perform(args: readonly string[], o: RunOptions, onOutput?: (output: ReadableStream<Uint8Array>) => void): Promise<CommandResult> {
    o.signal?.throwIfAborted();
    const accept = o.accept === "any" ? "any" : o.accept?.slice();
    const command = args.slice();
    const argv: BStr[] = ["git"];
    for (const [k, v] of Object.entries(this.options.config ?? {})) argv.push("-c", fromText(`${k}=${String(v)}`));
    for (const arg of command) argv.push(fromText(arg));
    const task = this.task(argv, o);
    const own = new AbortController();
    const signal = o.signal ? AbortSignal.any([o.signal, own.signal]) : own.signal;
    const on: Listeners = { ...this.listeners(own), signal, onOutput };
    const r = await (this.threads ? this.threads.run(task, on) : runTask(this.platform, task, on)).catch((e: unknown) => {
      signal.throwIfAborted();
      throw e;
    });
    if (r.exitCode !== 0) signal.throwIfAborted();
    const result = new Result(r);
    const ok = accept === "any" || (accept ?? [0]).includes(r.exitCode);
    if (!ok) throw new GitCommandError(command, result);
    return result;
  }

  /**
   * Run a git command and collect its output:
   * `await git.run(["log", "--oneline", "-5"])`.
   */
  run(args: readonly string[], o: RunOptions = {}): Promise<CommandResult> {
    return this.perform(args, o);
  }

  /**
   * Run a git command and read its output while it is written, for long histories, big files and archives:
   * `new Response(git.stream(["archive", "--format=zip", "main"]))`. The stream breaks off with an error when the
   * command fails, and the command ends when nobody reads on.
   */
  stream(args: readonly string[], o: Omit<RunOptions, "accept"> = {}): ReadableStream<Uint8Array> {
    const gone = new AbortController();
    const external = o.signal;
    const signal = external ? AbortSignal.any([external, gone.signal]) : gone.signal;
    let work: Promise<unknown>;
    let from: ReadableStreamDefaultReader<Uint8Array> | undefined;
    return new ReadableStream<Uint8Array>(
      {
        start: (to) =>
          new Promise<void>((ready, fail) => {
            work = this.perform(args, { ...o, signal }, (output) => {
              const reader = output.getReader();
              from = reader;
              // A producer can be waiting for a paused reader, or still starting in a worker.
              const abort = (): void => {
                to.error(signal.reason);
                void reader.cancel(signal.reason).catch(() => {});
              };
              if (signal.aborted) abort();
              else if (external) {
                const release = (): void => external.removeEventListener("abort", abort);
                external.addEventListener("abort", abort, { once: true });
                void reader.closed.then(release, release);
              }
              ready();
            });
            work.catch(fail);
          }),
        async pull(to) {
          const r = await from!.read();
          signal.throwIfAborted();
          if (!r.done) return to.enqueue(r.value);
          await work;
          signal.throwIfAborted();
          to.close();
        },
        async cancel(why) {
          gone.abort(why);
          await from?.cancel(why).catch(() => {});
          await work.catch(() => {});
        },
      },
      { highWaterMark: 0 },
    );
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
    if (o.initialBranch !== undefined) args.push(`--initial-branch=${nonempty("initialBranch", o.initialBranch)}`);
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
    if (o.branch !== undefined) args.push(`--branch=${nonempty("branch", o.branch)}`);
    if (o.depth !== undefined) args.push(`--depth=${count("depth", o.depth, 1)}`);
    if (o.filter !== undefined) args.push(`--filter=${nonempty("filter", o.filter)}`);
    if (o.origin !== undefined) args.push(`--origin=${nonempty("origin", o.origin)}`);
    await this.run([...args, "--", url, dir], { signal: o.signal });
    return Repo.open(this, dir);
  }
  /** Branches and tags of a remote repository, or those that match one of the patterns. */
  async lsRemote(url: string, patterns: string | readonly string[] = [], o: Stoppable = {}): Promise<{ name: string; oid: string }[]> {
    const { stdout } = await this.run(["ls-remote", "--quiet", "--", url, ...list(patterns)], { signal: o.signal });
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
      return httpHandler(() => this.context(), (call, on) => (this.threads ? this.threads.serve(call, on) : answerCall(this.platform, call, on)), o);
    };
    return async (request) => (await (handler ??= load()))(request);
  }
  async version(): Promise<string> {
    return (await this.run(["version"])).stdout.trim();
  }
  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }

  /** Call off what the threads of `threads` are doing, and end them. They also end with the program, and start again when needed. */
  async close(): Promise<void> {
    await this.threads?.close();
  }
}
