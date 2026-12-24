import fs from "node:fs";
import { Context, type Env } from "../context.js";
import { isatty } from "../platform/builtins.js";
import { nodePlatform } from "../platform/node.js";
import { supervise } from "../platform/node-ending.js";
import { fromText, type BStr } from "../util/bytes.js";
import { FdOutput, Input } from "../util/io.js";
import { normalizeAbs } from "../util/paths.js";
import { install, main } from "./main.js";

/** Arguments and environment lose bytes that are not UTF-8 on their way through JavaScript; the kernel still has them. */
function rawStrings(file: string): BStr[] | null {
  try {
    const t = fs.readFileSync(file, "latin1");
    return t.endsWith("\0") ? t.slice(0, -1).split("\0") : t.split("\0");
  } catch {
    return null;
  }
}

function argvBytes(argv: readonly string[]): BStr[] {
  if (argv.some((a) => a.includes("\ufffd"))) {
    const raw = rawStrings("/proc/self/cmdline");
    if (raw && raw.length >= argv.length) return raw.slice(raw.length - argv.length);
  }
  return argv.map(fromText);
}

export function envBytes(env: NodeJS.ProcessEnv, raw = true): Env {
  const out: Env = {};
  let lossy = false;
  for (const k in env) {
    const v = env[k]!;
    if (v.includes("\ufffd")) lossy = true;
    out[fromText(k)] = fromText(v);
  }
  if (lossy && raw) {
    for (const l of rawStrings("/proc/self/environ") ?? []) {
      const eq = l.indexOf("=");
      if (eq > 0) out[l.slice(0, eq)] = l.slice(eq + 1);
    }
  }
  return out;
}

/** Where we are; null when that directory is gone. */
function currentDir(): BStr | null {
  try {
    return fromText(process.cwd());
  } catch {
    return null;
  }
}

export interface Launch {
  argv: readonly string[];
  execPath: string;
}

/** Run a command line that has this process for itself. */
const supervised = (ctx: Context, argv: BStr[]): Promise<number> =>
  supervise({ cleanUp: () => ctx.runExitHandlers(), lastPage: () => ctx.pager.leave?.() ?? null }, () => main(ctx, argv));

export async function run(l: Launch): Promise<number> {
  const env = envBytes(process.env);
  install.execPath = normalizeAbs(fromText(l.execPath));
  const { fs: pfs } = nodePlatform;
  const ctx = new Context({
    platform: nodePlatform,
    env,
    cwd: currentDir(),
    stdin: Input.fromFd(pfs, 0, isatty(0)),
    stdout: new FdOutput(pfs, 1, isatty(1)),
    stderr: new FdOutput(pfs, 2, isatty(2), true),
  });
  return supervised(ctx, argvBytes(l.argv));
}

/** Same as `run`, for a process that serves many invocations. Used by test tooling. */
export async function runRequest(r: { argv: BStr[]; env: Env; cwd: BStr | null; execPath: string }): Promise<number> {
  install.execPath = normalizeAbs(fromText(r.execPath));
  const { fs: pfs } = nodePlatform;
  const ctx = new Context({
    platform: nodePlatform,
    env: r.env,
    cwd: r.cwd,
    stdin: Input.fromFd(pfs, 0, isatty(0)),
    stdout: new FdOutput(pfs, 1, isatty(1)),
    stderr: new FdOutput(pfs, 2, isatty(2), true),
  });
  return supervised(ctx, r.argv);
}
