import { childEnv } from "../cli/main.js";
import { runGit } from "../cli/nested.js";
import type { ByteSource, ChildProcess } from "../platform/types.js";
import type { Repository } from "../repository.js";
import { unbin, type BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { PipeClosed, type Output } from "../util/io.js";

export interface PackerOptions {
  /** Shell command to run in place of pack-objects, which gets its command line. */
  hook?: BStr | null;
  /** Call `idle` after this many seconds of silence; 0 never does. */
  keepAlive?: number;
  idle?: () => Promise<void>;
  /** These get the output piece by piece, and pass it on in the order of the calls. */
  stdout: (data: Uint8Array) => Promise<void>;
  stderr: (data: Uint8Array) => Promise<void>;
}

/** Run `git pack-objects`. */
export async function runPackObjects(repo: Repository, args: readonly BStr[], input: BStr, o: PackerOptions): Promise<number> {
  const { ctx } = repo;
  if (o.hook) return runHook(repo, [o.hook, "git", ...args], input, o);
  const { platform } = ctx;
  const every = (o.keepAlive ?? 0) * 1000;
  const out = new Passing(() => platform.now());
  const onProgress = (): void => {
    if (platform.now() - out.last >= every) out.pass(o.idle!());
  };
  const { status } = await runGit(ctx, args, {
    env: { GIT_DIR: repo.gitDir },
    stdin: input,
    stdout: out.to(o.stdout),
    stderr: out.to(o.stderr),
    ...(every && o.idle ? { onProgress } : {}),
  });
  await out.settle();
  if (out.failure) throw out.failure;
  return status;
}

/** Gives the output of a command to functions that take their time. */
class Passing {
  last: number;
  failure: unknown = null;
  private pending: Promise<void>[] = [];
  constructor(private readonly now: () => number) {
    this.last = now();
  }

  to(give: (data: Uint8Array) => Promise<void>): Output {
    return {
      write: (data) => {
        if (this.failure) throw new PipeClosed();
        if (data.length) this.pass(give(typeof data === "string" ? unbin(data) : data));
      },
      flush() {},
      settle: () => this.settle(),
      isTTY: false,
      fd: null,
    };
  }
  pass(given: Promise<void>): void {
    this.last = this.now();
    this.pending.push(given.catch((e: unknown) => void (this.failure ??= e)));
  }
  async settle(): Promise<void> {
    await Promise.all(this.pending.splice(0));
  }
}

async function runHook({ ctx, gitDir }: Repository, argv: BStr[], input: BStr, o: PackerOptions): Promise<number> {
  const { processes } = ctx.platform;
  if (!processes) throw fatal(`cannot run ${argv[0]}: this platform has no processes`, "UNSUPPORTED");
  ctx.stdout.flush();
  const t = ctx.traceChild(argv, { shell: true });
  const child = processes.spawn(argv, { cwd: ctx.cwd, env: { ...childEnv(ctx), GIT_DIR: gitDir }, shell: true, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const status = await relay(child, unbin(input), o);
  t.exit(child.pid, status);
  return status;
}

async function relay(child: ChildProcess, input: Uint8Array, o: PackerOptions): Promise<number> {
  // One piece at a time, so that what the callbacks write never interleaves.
  let turn = Promise.resolve();
  const serial = (f: () => Promise<void>): Promise<void> => (turn = turn.then(f));
  let last = Date.now();
  const pump = async (s: ByteSource, f: (data: Uint8Array) => Promise<void>): Promise<void> => {
    for (let b = await s.read(); b !== null; b = await s.read()) {
      last = Date.now();
      const data = b;
      await serial(() => f(data));
    }
  };
  const every = (o.keepAlive ?? 0) * 1000;
  const timer = every
    ? setInterval(() => {
        if (Date.now() - last >= every) {
          last = Date.now();
          void serial(o.idle ?? (() => Promise.resolve()));
        }
      }, every / 2)
    : null;
  const feed = child.stdin!.write(input).then(
    () => child.stdin!.end(),
    () => {},
  );
  await Promise.all([pump(child.stderr!, o.stderr), pump(child.stdout!, o.stdout), feed]);
  if (timer) clearInterval(timer);
  return (await child.wait()).status;
}
