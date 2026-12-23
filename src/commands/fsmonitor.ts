import { childEnv } from "../cli/main.js";
import { badVariable, entryInt } from "../config/config.js";
import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import { daemonListens, tellDaemon } from "../fsmonitor/client.js";
import { monitorFailure, monitorObstacle, socketPath } from "../fsmonitor/place.js";
import { MonitorServer } from "../fsmonitor/server.js";
import type { Repository } from "../repository.js";
import { isDir } from "../platform/types.js";
import type { BStr } from "../util/bytes.js";
import { fatal, GitError, strerror } from "../util/errors.js";

const USAGE = ["git fsmonitor--daemon start [<options>]", "git fsmonitor--daemon run [<options>]", "git fsmonitor--daemon stop", "git fsmonitor--daemon status"];

/** Ways to look after the process that watches a work tree. */
export function fsmonitorDaemon(c: Invocation): number | Promise<number> {
  const { ctx, repo } = c;
  let threads = setting(repo, "fsmonitor.ipcthreads", 1) ?? 8;
  let timeout = setting(repo, "fsmonitor.starttimeout", 0) ?? 60;
  const announce = !!repo.config.boolOrInt("fsmonitor.announcestartup");
  const p = new Options(ctx, USAGE)
    .bool("detach", "detach from console", () => {})
    .int("ipc-threads", "n", "use <n> ipc worker threads", (v) => (threads = v))
    .int("start-timeout", "n", "max seconds to wait for background daemon startup", (v) => (timeout = v));
  const args = p.parse(c.args);
  if (args.length !== 1) throw p.usageError();
  if (threads < 1) throw fatal(`invalid 'ipc-threads' value (${threads})`);
  const what = args[0]!;
  if (!["start", "run", "stop", "status"].includes(what)) throw fatal(`Unhandled subcommand '${what}'`);
  const obstacle = monitorObstacle(repo);
  if (obstacle !== null) throw monitorFailure(obstacle);
  if (what === "stop") return stop(repo);
  const top = repo.requireWorkTree();
  const running = daemonListens(repo);
  if (what === "status") {
    ctx.out(`fsmonitor-daemon is ${running ? "" : "not "}watching '${top}'\n`);
    return running ? 0 : 1;
  }
  if (running) throw fatal(`fsmonitor--daemon is already running '${top}'`);
  if (announce) ctx.err(`${what === "run" ? "running" : "starting"} fsmonitor-daemon in '${top}'\n`);
  return what === "run" ? run(repo) : start(repo, threads, timeout);
}

function setting(repo: Repository, key: BStr, least: number): number | null {
  const e = repo.config.entry(key);
  if (!e) return null;
  const n = entryInt(e);
  if (n < least) throw badVariable(e, `value of '${key}' out of range: ${n}`);
  return n;
}

function stop(repo: Repository): number {
  const { platform } = repo.ctx;
  if (tellDaemon(repo, "quit") === null) throw fatal("fsmonitor--daemon is not running");
  while (daemonListens(repo)) platform.sleep(10);
  return 0;
}

async function run(repo: Repository): Promise<number> {
  try {
    await new MonitorServer(repo).run();
    return 0;
  } catch (e) {
    repo.ctx.error(`could not start IPC thread pool on '${socketPath(repo)}': ${strerror(e instanceof GitError ? e.cause : e)}`);
    return 1;
  }
}

/** Run the daemon in the background and wait until it answers. */
async function start(repo: Repository, threads: number, timeout: number): Promise<number> {
  const { ctx } = repo;
  const { platform } = ctx;
  if (!platform.processes) throw fatal("fsmonitor--daemon not supported on this platform", "UNSUPPORTED");
  const args = ["fsmonitor--daemon", "run", "--detach", `--ipc-threads=${threads}`];
  const t = ctx.traceChild(["git", ...args], { cls: "background" });
  // It lives elsewhere, so that it does not keep our directory in use.
  const child = platform.processes.spawn(["git", "-C", ctx.cwd, ...args], {
    cwd: ctx.home() ?? "/", env: childEnv(ctx), stdin: "ignore", stdout: "ignore", stderr: "ignore", detached: true,
  });
  let gone = false;
  child.wait().then(
    () => (gone = true),
    () => (gone = true),
  );
  const until = timeout < 0 ? Infinity : platform.now() + timeout * 1000;
  const failed = (why: BStr): number => {
    ctx.error(why);
    return 1;
  };
  while (!daemonListens(repo)) {
    const st = ctx.fs.stat(socketPath(repo));
    if (st && isDir(st.mode)) return failed("daemon failed to start");
    if (gone) return failed("daemon terminated");
    if (platform.now() >= until) return failed("daemon not online yet");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  t.exit(child.pid, 0);
  return 0;
}
