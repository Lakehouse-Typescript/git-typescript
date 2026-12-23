import type { Repository } from "./repository.js";
import type { StdioSpec } from "./platform/types.js";
import { unbin, type BStr } from "./util/bytes.js";
import { isAbs, join } from "./util/paths.js";

export interface HookOptions {
  /** Input for the hook, built only when a hook exists. */
  stdin?: BStr | (() => BStr);
  env?: Record<string, BStr>;
  /** Where the hook's standard output goes; hooks write to stderr by default so that they cannot spoil ours. */
  stdout?: StdioSpec;
  /** Set to receive what the hook printed. */
  onOutput?: (out: Uint8Array) => void;
}

/** Path of a runnable hook, or null. */
export function findHook(repo: Repository, name: string): BStr | null {
  const { ctx } = repo;
  const dir = repo.config.path("core.hookspath", ctx);
  const base = dir === null ? repo.commonDir + "/hooks" : isAbs(dir) ? dir : join(repo.workTree ?? repo.gitDir, dir);
  const path = `${base}/${name}`;
  const st = ctx.fs.stat(path);
  if (!st || (st.mode & 0o170000) === 0o040000) return null;
  if (!ctx.fs.access(path, 1)) {
    if (repo.config.bool("advice.ignoredhook", true)) {
      ctx.hint(`The '${path.startsWith(repo.gitDir) ? repo.show(path) : path}' hook was ignored because it's not set as executable.\nYou can disable this warning with \`git config set advice.ignoredHook false\`.`);
    }
    return null;
  }
  return path;
}

/** Environment every hook sees. */
export function hookEnv(repo: Repository, extra: Record<string, BStr> = {}): Record<string, BStr> {
  const env = { ...repo.ctx.env, ...extra };
  if (repo.layout.explicit || repo.workTree === null || repo.gitDir !== repo.workTree + "/.git") env["GIT_DIR"] ??= repo.gitDir;
  return env;
}

/** Run a hook. Null when there is none, otherwise its exit status. */
export function runHook(repo: Repository, name: string, args: readonly BStr[], opts: HookOptions = {}): number | null {
  const { ctx } = repo;
  if (!ctx.canSpawn) return null;
  const path = findHook(repo, name);
  if (path === null) return null;
  const input = typeof opts.stdin === "function" ? opts.stdin() : opts.stdin;
  const r = ctx.run([path, ...args], {
    cwd: repo.workTree ?? repo.gitDir,
    env: hookEnv(repo, opts.env),
    stdin: input === undefined ? "ignore" : unbin(input),
    stdout: opts.onOutput ? "pipe" : (opts.stdout ?? (ctx.stderr.fd !== null ? { fd: ctx.stderr.fd } : "pipe")),
  });
  if (r.error !== undefined) {
    ctx.error(`cannot exec '${repo.show(path)}': ${r.error}`);
    return 1;
  }
  if (opts.onOutput) opts.onOutput(r.stdout);
  else if (r.stdout.length) ctx.stderr.write(r.stdout);
  return r.status;
}
