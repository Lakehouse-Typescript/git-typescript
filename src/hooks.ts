import { eventDisabled, hookJobs, listHooks, type Hook, type HookHost } from "./hook-list.js";
import type { Repository } from "./repository.js";
import type { RunOptions } from "./context.js";
import type { ChildProcess, SpawnResult, StdioSpec } from "./platform/types.js";
import { bin, toHex, unbin, type BStr } from "./util/bytes.js";
import { fatal, strerror } from "./util/errors.js";
import { removeTree } from "./util/fsutil.js";
import { resolve } from "./util/paths.js";
import { shQuote } from "./util/quote.js";
import { tempDir } from "./util/tempfile.js";

export interface HookOptions {
  /** Input for the hooks, built only when one exists. Each gets all of it. */
  stdin?: BStr | Uint8Array | (() => BStr | Uint8Array);
  /** Changes to the environment; undefined takes a variable away. */
  env?: Record<string, BStr | undefined>;
  /** Where standard output goes; hooks write to stderr by default so that they cannot spoil ours. */
  stdout?: StdioSpec;
  /** Set to receive what the hooks printed. */
  onOutput?: (out: Uint8Array) => void;
  /** From -j: overrules the configuration. */
  jobs?: number | null;
}

/** Environment every hook sees. */
export function hookEnv(repo: Repository, extra: Record<string, BStr | undefined> = {}): Record<string, BStr> {
  const env = { ...repo.ctx.env };
  if (repo.layout.explicit || repo.workTree === null || repo.gitDir !== repo.workTree + "/.git") env["GIT_DIR"] ??= repo.gitDir;
  return changedEnv(env, extra);
}
function changedEnv(env: Record<string, BStr>, changes: Record<string, BStr | undefined> = {}): Record<string, BStr> {
  for (const [name, value] of Object.entries(changes)) {
    if (value === undefined) delete env[name];
    else env[name] = value;
  }
  return env;
}

/** Run everything set up for an event. Null when there is nothing, otherwise the exit statuses taken together. */
export function runHook(repo: Repository, name: string, args: readonly BStr[], opts: HookOptions = {}): number | null {
  if (!repo.ctx.canSpawn) return null;
  return runHooks({ ctx: repo.ctx, config: repo.config, repo }, name, args, opts);
}

/** The same, still open to signals while hooks are at work: for the ones that may take long while we hold a lock. */
export async function awaitHook(repo: Repository, name: string, args: readonly BStr[], opts: HookOptions = {}): Promise<number | null> {
  const { ctx } = repo;
  if (!ctx.canSpawn) return null;
  const work = hookWork({ ctx, config: repo.config, repo }, name, args, opts);
  let at = work.next();
  while (!at.done) {
    const { argv, ...how } = at.value;
    at = await ctx.runOpen(argv, how).then((r) => work.next(r), (e) => work.throw(e));
  }
  return at.value;
}

/** The same without a repository. */
export function runHooks(host: HookHost, event: BStr, args: readonly BStr[], opts: HookOptions = {}): number | null {
  const work = hookWork(host, event, args, opts);
  let at = work.next();
  while (!at.done) {
    const { argv, ...how } = at.value;
    let r;
    try {
      r = host.ctx.run(argv, how);
    } catch (e) {
      at = work.throw(e);
      continue;
    }
    at = work.next(r);
  }
  return at.value;
}

/** Hooks that can turn down what they are asked about. */
const JUDGES = /^(pre-|commit-msg$|prepare-commit-msg$|applypatch-msg$|sendemail-validate$|reference-transaction$|post-checkout$)/;

/** Asks for one program after the other to be run. */
type Work<T> = Generator<{ argv: BStr[] } & RunOptions, T, SpawnResult>;

function* hookWork(host: HookHost, event: BStr, args: readonly BStr[], opts: HookOptions): Work<number | null> {
  const all = listHooks(host, event);
  if (all.length === 0) return null;
  if (eventDisabled(host, event)) return 0;
  let hooks = all.filter((x) => !x.disabled);
  if (hooks.length === 0) return 0;
  const { ctx } = host;
  const jobs = hookJobs(host, event, all, opts.jobs ?? null);
  const given = typeof opts.stdin === "function" ? opts.stdin() : opts.stdin;
  const input = typeof given === "string" ? unbin(given) : given;
  // What cannot be started keeps the hooks after it from running as well.
  const broken = hooks.findIndex((x) => x.command === "");
  const complaint = (): void => ctx.error("cannot run : No such file or directory");
  if (broken >= 0) hooks = hooks.slice(0, broken);
  ctx.trace.enter("hook", event, `max:${jobs}`);
  try {
    let status = broken < 0 ? 0 : 1;
    if (jobs > 1) {
      if (broken >= 0) complaint();
      return hooks.length ? status | (yield* runParallel(host, event, hooks, args, jobs, input, opts)) : status;
    }
    for (const h of hooks) status |= yield* runOne(host, event, h, args, input, opts);
    if (broken >= 0) complaint();
    if (status !== 0 && JUDGES.test(event)) ctx.because("HOOK_REJECTED");
    return status;
  } finally {
    ctx.trace.leave("hook", event);
  }
}

interface Place {
  cwd: BStr;
  env: Record<string, BStr>;
}
function surroundings({ ctx, repo }: HookHost, opts: HookOptions): Place {
  if (!repo) return { cwd: ctx.cwd, env: changedEnv({ ...ctx.env }, opts.env) };
  const { workTree, gitDir } = repo;
  const cwd = workTree ?? ctx.cwd;
  return { cwd, env: hookEnv(repo, cwd === gitDir && ctx.env["GIT_DIR"] === undefined ? { GIT_DIR: ".", ...opts.env } : opts.env) };
}

/** Scripts are started by the path that git shows for them, when it is right from where they run. */
function program(host: HookHost, h: Hook, { cwd, env }: Place): BStr {
  let shown = shownCommand(host, h);
  if (env["GIT_DIR"] === "." && h.name === null && shown.startsWith(cwd + "/")) shown = shown.slice(cwd.length + 1);
  return h.name !== null || resolve(cwd, shown) === resolve("/", h.command) ? shown : h.command;
}

function* runOne(host: HookHost, event: BStr, h: Hook, args: readonly BStr[], input: Uint8Array | undefined, opts: HookOptions): Work<number> {
  const { ctx } = host;
  const place = surroundings(host, opts);
  const argv = [program(host, h, place), ...args];
  // Without a file for both, a shell joins what goes to standard output and to standard error, in the right order.
  const joined = !opts.onOutput && opts.stdout === undefined && ctx.stderr.fd === null;
  const r = yield {
    argv: joined ? joinedOutput(h, argv) : argv,
    ...place,
    shell: h.name !== null && !joined,
    stdin: input ?? "ignore",
    stdout: joined ? "ignore" : opts.onOutput ? "pipe" : (opts.stdout ?? { fd: ctx.stderr.fd! }),
    ...(joined ? { stderr: "pipe" } : {}),
    traceAs: { cls: "hook", hook: event },
  };
  const why = joined && (r.status === 126 || r.status === 127) ? /^[^\n]*: exec: [^\n]*: (?:[^:\n]*(not found|No such file)|[^:\n]*denied)[^\n]*\n$/i.exec(bin(r.stderr)) : null;
  const error = r.error ?? (why ? (why[1] ? "ENOENT" : "EACCES") : undefined);
  if (error !== undefined) {
    complain(host, h, strerror({ code: error }));
    return 1;
  }
  if (joined) ctx.stderr.write(r.stderr);
  opts.onOutput?.(r.stdout);
  ctx.tellDeath(shownCommand(host, h), r);
  return r.status;
}

/** A command line that runs a hook with its standard output joined to its standard error. */
function joinedOutput(h: Hook, argv: BStr[]): BStr[] {
  return ["sh", "-c", h.name === null ? 'exec "$0" "$@" 1>&2' : `{ ${h.command} "$@"\n} 1>&2`, ...argv];
}

function shownCommand({ repo }: HookHost, h: Hook): BStr {
  if (h.name !== null || !repo) return h.command;
  return h.given ?? repo.show(h.command);
}
function complain(host: HookHost, h: Hook, why: string): void {
  const what = shownCommand(host, h);
  if (what.includes("/")) host.ctx.err(`fatal: cannot exec '${what}': ${why}\n`);
  else host.ctx.error(`cannot run ${what}: ${why}`);
}

/** Runs every job in $@ at most once, whichever worker gets to it first, and keeps their output apart. */
const WORKER = `d=$1; n=$2; shift 2
work() { for i; do mkdir "$d/$i.lock" 2>/dev/null || continue; sh "$d/$i.sh" >"$d/$i.out" 2>&1 <"$d/$i.in"; echo $? >"$d/$i.rc"; done; }
while [ "$n" -gt 0 ]; do work "$@" & n=$((n - 1)); done
wait`;

function* runParallel(host: HookHost, event: BStr, hooks: readonly Hook[], args: readonly BStr[], jobs: number, input: Uint8Array | undefined, opts: HookOptions): Work<number> {
  const { ctx } = host;
  const dir = `${tempDir(ctx)}/git-hooks-${toHex(ctx.platform.randomBytes(6))}`;
  const forget = ctx.onExit(() => removeTree(ctx.fs, dir));
  try {
    ctx.fs.mkdir(dir, 0o700);
    const place = surroundings(host, opts);
    const more = args.map((a) => " " + shQuote(a)).join("");
    hooks.forEach((h, i) => {
      const line = h.name === null ? `exec ${shQuote(program(host, h, place))}${more}` : `exec sh -c ${shQuote(`${h.command} "$@"`)} ${shQuote(h.command)}${more}`;
      ctx.fs.writeFile(`${dir}/${i}.sh`, unbin(line + "\n"));
      ctx.fs.writeFile(`${dir}/${i}.in`, input ?? new Uint8Array(0));
    });
    const traces = hooks.map((h) => ctx.traceChild([h.command, ...args], { cls: "hook", hook: event, shell: h.name !== null }));
    const r = yield { argv: ["sh", "-c", WORKER, "sh", dir, String(Math.min(jobs, hooks.length)), ...hooks.map((_, i) => String(i))], ...place, stdout: "ignore", traceAs: null };
    if (r.error !== undefined) throw fatal(`cannot run sh: ${strerror({ code: r.error })}`);
    let status = 0;
    hooks.forEach((h, i) => {
      const out = ctx.fs.readFile(`${dir}/${i}.out`);
      if (opts.onOutput) opts.onOutput(out);
      else ctx.stderr.write(out);
      const rc = Number(new TextDecoder().decode(ctx.fs.readFile(`${dir}/${i}.rc`)));
      if (rc > 128 && rc < 160) ctx.error(`${shownCommand(host, h)} died of signal ${rc - 128}`);
      traces[i]!.exit(0, rc);
      status |= rc;
    });
    return status;
  } finally {
    forget();
    removeTree(ctx.fs, dir);
  }
}

export interface HookStreamOptions {
  stdin?: BStr | (() => BStr);
  env?: Record<string, BStr>;
  cwd?: BStr;
  /** Gets everything hooks print, as it comes; without it they write to our stderr. */
  onOutput?: (data: Uint8Array) => Promise<void>;
}

/** Like runHook, but passing on what hooks print while they run. */
export async function runHookLive(repo: Repository, event: BStr, args: readonly BStr[], opts: HookStreamOptions = {}): Promise<number | null> {
  const { ctx } = repo;
  const { processes } = ctx.platform;
  const host = { ctx, config: repo.config, repo };
  const hooks = processes ? listHooks(host, event).filter((h) => !h.disabled) : [];
  if (hooks.length === 0 || eventDisabled(host, event)) return hooks.length ? 0 : null;
  const input = unbin(typeof opts.stdin === "function" ? opts.stdin() : (opts.stdin ?? ""));
  let status = 0;
  ctx.trace.enter("hook", event, "max:1");
  for (const h of hooks) {
    const { live, trace } = startHook(repo, h, event, args, opts, input.length ? "pipe" : "ignore");
    // A hook need not read its input.
    const feed = live.stdin ? live.stdin.write(input).then(() => live.stdin!.end()).catch(() => {}) : null;
    if (live.stderr) for (let b = await live.stderr.read(); b !== null; b = await live.stderr.read()) await opts.onOutput!(b);
    await feed;
    const r = await live.wait();
    trace.exit(live.pid, r.status);
    ctx.tellDeath(shownCommand(host, h), r);
    status |= r.status;
  }
  ctx.trace.leave("hook", event);
  return status;
}

/** Start one hook with its standard output joined to its standard error, unless `stdout` asks for a pipe. */
export function startHook(repo: Repository, h: Hook, event: BStr, args: readonly BStr[], opts: HookStreamOptions, stdin: "pipe" | "ignore", stdout: "pipe" | "stderr" = "stderr"): { live: ChildProcess; trace: ReturnType<Repository["ctx"]["traceChild"]> } {
  const { ctx } = repo;
  const trace = ctx.traceChild([h.command, ...args], { cls: "hook", hook: event, shell: h.name !== null });
  const place = { cwd: opts.cwd ?? repo.workTree ?? repo.gitDir, env: hookEnv(repo, opts.env) };
  const argv = [program({ ctx, config: repo.config, repo }, h, place), ...args];
  const live = ctx.platform.processes!.spawn(stdout === "stderr" ? joinedOutput(h, argv) : argv, {
    ...place,
    shell: stdout === "pipe" && h.name !== null,
    stdin,
    stdout: stdout === "pipe" ? "pipe" : "inherit",
    stderr: opts.onOutput ? "pipe" : "inherit",
  });
  return { live, trace };
}
