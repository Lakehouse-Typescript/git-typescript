import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import { register, unregister } from "../maintenance/register.js";
import { maintain } from "../maintenance/run.js";
import { SCHEDULERS, startSchedule, stopSchedule } from "../maintenance/scheduler/index.js";
import { GcSettings } from "../maintenance/settings.js";
import { parseFrequency, tasksFor, type Frequency } from "../maintenance/strategy.js";
import { TASKS, Upkeep, type Task } from "../maintenance/tasks.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { ExitError, fatal } from "../util/errors.js";

type Action = (repo: Repository, args: BStr[]) => number | void | Promise<number>;

const ACTIONS: Record<string, Action> = { run, start, stop, register: registerHere, unregister: unregisterHere, "is-needed": isNeeded };

/** Keep repositories quick to work with. */
export function maintenance(c: Invocation): number | void | Promise<number> {
  let action: Action | null = null;
  const o = new Options(c.ctx, ["git maintenance <subcommand> [<options>]"]);
  for (const [name, f] of Object.entries(ACTIONS)) o.sub(name, () => (action = f));
  const rest = o.parse(c.args);
  if (!action) throw o.usageError("need a subcommand");
  return (action as Action)(c.repo, rest);
}

/** `--task`, which may come several times. */
function taskOption(o: Options, help: string): Task[] {
  const chosen: Task[] = [];
  o.str("task", "task", help, (name) => {
    const task = TASKS.find((t) => t.name === name!.toLowerCase());
    if (!task) throw o.fail(`'${name}' is not a valid task`);
    if (chosen.includes(task)) throw o.fail(`task '${name}' cannot be selected multiple times`);
    chosen.push(task);
  }, { noNeg: true });
  return chosen;
}

const RUN = "git maintenance run [--auto] [--[no-]quiet] [--task=<task>] [--schedule]";

async function run(repo: Repository, args: BStr[]): Promise<number> {
  const { ctx } = repo;
  const s = { auto: false, quiet: !ctx.stderr.isTTY, detach: false, background: false };
  let schedule: Frequency | null = null;
  const o = new Options(ctx, [RUN]);
  o.bool("auto", "run tasks based on the state of the repository", (v) => (s.auto = v));
  o.bool("detach", "perform maintenance in the background", (v) => (s.detach = v));
  o.str("schedule", "frequency", "run tasks based on frequency", (v) => {
    if (v === null) throw fatal("--no-schedule is not allowed", "INVALID_ARGUMENT");
    schedule = parseFrequency(v);
    if (schedule === null) throw fatal(`unrecognized --schedule argument '${v}'`, "INVALID_ARGUMENT");
  });
  o.bool("quiet", "do not report progress or other information over stderr", (v) => (s.quiet = v));
  const chosen = taskOption(o, "run a specific task");
  // What a detached run starts for the rest of the work.
  if (args[0] === "--background") [s.background, args] = [true, args.slice(1)];
  if (o.parse(args).length) throw o.usageError();
  const together = (a: string): Error => fatal(`options '${a}' and '--schedule=' cannot be used together`, "INVALID_ARGUMENT");
  if (schedule && s.auto) throw together("--auto");
  if (schedule && chosen.length) throw together("--task=");
  const settings = new GcSettings(repo);
  const tasks = chosen.length ? chosen : tasksFor(repo, schedule);
  return (await maintain(repo, settings, tasks, s)) ? 0 : 1;
}

function isNeeded(repo: Repository, args: BStr[]): number {
  let auto = false;
  const o = new Options(repo.ctx, ["git maintenance is-needed [--task=<task>] [--schedule]"]);
  o.bool("auto", "run tasks based on the state of the repository", (v) => (auto = v));
  const chosen = taskOption(o, "check a specific task");
  if (o.parse(args).length) throw o.usageError();
  const u = new Upkeep(repo, new GcSettings(repo), auto, true);
  const tasks = chosen.length ? chosen : tasksFor(repo, null);
  return !auto || tasks.some((t) => t.needed(u)) ? 0 : 1;
}

function start(repo: Repository, args: BStr[]): void {
  let scheduler = "auto";
  const o = new Options(repo.ctx, ["git maintenance start [--scheduler=<scheduler>]"]);
  o.str("scheduler", "scheduler", "scheduler to trigger git maintenance run", (v) => {
    const program = SCHEDULERS[v!.toLowerCase()];
    if (!program) throw o.fail(`unrecognized --scheduler argument '${v}'`);
    scheduler = program;
  }, { noNeg: true });
  if (o.parse(args).length) throw o.usageError();
  if (!startSchedule(repo, scheduler)) throw fatal("failed to set up maintenance schedule");
  register(repo, null);
}

function stop(repo: Repository, args: BStr[]): void {
  const o = new Options(repo.ctx, ["git maintenance stop"]);
  if (o.parse(args).length) throw o.usageError();
  if (!stopSchedule(repo)) throw new ExitError(255);
}

function registerHere(repo: Repository, args: BStr[]): void {
  let file: BStr | null = null;
  const o = new Options(repo.ctx, ["git maintenance register [--config-file <path>]"]);
  o.str("config-file", "file", "use given config file", (v) => (file = v));
  if (o.parse(args).length) throw o.usageError();
  register(repo, file);
}

function unregisterHere(repo: Repository, args: BStr[]): void {
  let file: BStr | null = null;
  let force = false;
  const o = new Options(repo.ctx, ["git maintenance unregister [--config-file <path>] [--force]"]);
  o.str("config-file", "file", "use given config file", (v) => (file = v));
  o.bool("f,force", "return success even if repository was not registered", (v) => (force = v));
  if (o.parse(args).length) throw o.usageError();
  unregister(repo, file, force);
}
