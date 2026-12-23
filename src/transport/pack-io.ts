import type { Repository } from "../repository.js";
import { unbin, type BStr } from "../util/bytes.js";
import type { ByteSource, ChildProcess } from "../platform/types.js";
import { childEnv } from "../cli/main.js";
import { fatal } from "../util/errors.js";

export interface PackerOptions {
  /** Shell command to run in place of pack-objects, which gets its command line. */
  hook?: BStr | null;
  /** Call `idle` after this many seconds of silence; 0 never does. */
  keepAlive?: number;
  idle?: () => Promise<void>;
  stdout: (data: Uint8Array) => Promise<void>;
  stderr: (data: Uint8Array) => Promise<void>;
}

/** Run `git pack-objects`; the callbacks get its output piece by piece. */
export async function runPackObjects(repo: Repository, args: readonly BStr[], input: BStr, o: PackerOptions): Promise<number> {
  const { ctx } = repo;
  const { processes } = ctx.platform;
  if (!processes) throw fatal("cannot run pack-objects: this platform has no processes", "UNSUPPORTED");
  const argv = [...(o.hook ? [o.hook] : []), "git", ...args];
  ctx.stdout.flush();
  const t = ctx.traceChild(argv, { shell: !!o.hook });
  const child = processes.spawn(argv, { cwd: ctx.cwd, env: { ...childEnv(ctx), GIT_DIR: repo.gitDir }, shell: !!o.hook, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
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
