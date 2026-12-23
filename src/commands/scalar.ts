import { addConfigParameter, splitAssignment } from "../cli/main.js";
import { Options, USAGE } from "../cli/options.js";
import { missingValue } from "../config/config.js";
import type { Context } from "../context.js";
import { writeDiagnostics } from "../diagnostics.js";
import { tellDaemon } from "../fsmonitor/client.js";
import { clone, type CloneOptions } from "../scalar/clone.js";
import { enlistmentAt, findEnlistment, type Enlistment } from "../scalar/enlistment.js";
import { complain, forget, git, register, setMaintenance, unregister } from "../scalar/registration.js";
import { configureRepository } from "../scalar/settings.js";
import { protectedConfig } from "../setup.js";
import type { BStr } from "../util/bytes.js";
import { formatDate } from "../util/date.js";
import { fatal, GitError, isErrno, strerror } from "../util/errors.js";
import { exists, isDirectory, removeTree } from "../util/fsutil.js";
import { isInside } from "../util/paths.js";
import { versionText } from "../version.js";

type Subcommand = (ctx: Context, args: BStr[]) => Promise<boolean> | boolean;

const COMMANDS: Record<string, Subcommand> = {
  clone: cloneCommand,
  list,
  register: registerCommand,
  unregister: unregisterCommand,
  run,
  reconfigure,
  delete: remove,
  help,
  version,
  diagnose,
};
/** Maintenance tasks behind the names of `scalar run`. */
const TASKS: readonly [name: string, task: string | null][] = [
  ["config", null],
  ["commit-graph", "commit-graph"],
  ["fetch", "prefetch"],
  ["loose-objects", "loose-objects"],
  ["pack-files", "incremental-repack"],
];

/** The program `scalar`. */
export async function scalar(ctx: Context, args: readonly BStr[]): Promise<number> {
  let at = 0;
  for (; args[at] === "-C" || args[at] === "-c"; at += 2) {
    const value = args[at + 1];
    if (args[at] === "-C") {
      if (value === undefined) throw fatal("-C requires a <directory>");
      const dir = ctx.abs(value);
      const code = !ctx.fs.stat(dir) ? "ENOENT" : isDirectory(ctx.fs, dir) ? null : "ENOTDIR";
      if (code) throw fatal(`could not change to '${value}': ${strerror({ code })}`);
      ctx.cwd = ctx.fs.realpath(dir);
      ctx.env["PWD"] = ctx.cwd;
    } else {
      if (value === undefined) throw fatal("-c requires a <key>=<value> argument");
      addConfigParameter(ctx, ...splitAssignment(value));
    }
  }
  const command = Object.hasOwn(COMMANDS, args[at] ?? "") ? COMMANDS[args[at]!]! : null;
  if (command) return (await command(ctx, args.slice(at + 1))) ? 0 : 1;
  const names = Object.keys(COMMANDS).map((name) => `\t${name}\n`).join("");
  ctx.err(`usage: scalar [-C <directory>] [-c <key>=<value>] <command> [<options>]\n\nCommands:\n${names}\n`);
  return USAGE;
}

/** Options for a subcommand that takes at most one directory. */
function directory(o: Options, args: BStr[]): BStr | null {
  const rest = o.parse(args);
  if (rest.length > 1) throw o.usageError();
  return rest[0] ?? null;
}

function cloneCommand(ctx: Context, args: BStr[]): Promise<boolean> {
  const c: CloneOptions = { branch: null, full: false, singleBranch: false, src: true, tags: true, maintenance: true };
  const o = new Options(ctx, ["scalar clone [--single-branch] [--branch <main-branch>] [--full-clone]\n\t[--[no-]src] [--[no-]tags] [--[no-]maintenance] <url> [<enlistment>]"]);
  o.str("b,branch", "branch", "branch to checkout after clone", (v) => (c.branch = v));
  o.bool("full-clone", "when cloning, create full working directory", (v) => (c.full = v));
  o.bool("single-branch", "only download metadata for the branch that will be checked out", (v) => (c.singleBranch = v));
  o.bool("src", "create repository within 'src' directory", (v) => (c.src = v));
  o.bool("tags", "specify if tags should be fetched during clone", (v) => (c.tags = v));
  o.bool("maintenance", "specify if background maintenance should be enabled", (v) => (c.maintenance = v));
  const [url, target, extra] = o.parse(args);
  if (url === undefined || extra !== undefined) throw o.usageFatal("You must specify a repository to clone.");
  return clone(ctx, url, target ?? null, c);
}

async function list(ctx: Context, args: BStr[]): Promise<boolean> {
  if (args.length) throw fatal("`scalar list` does not take arguments");
  await git(ctx, ["config", "--global", "--get-all", "scalar.repo"]);
  return true;
}

function registerCommand(ctx: Context, args: BStr[]): Promise<boolean> {
  let maintain = true;
  const o = new Options(ctx, ["scalar register [--[no-]maintenance] [<enlistment>]"]);
  o.bool("maintenance", "specify if background maintenance should be enabled", (v) => (maintain = v));
  return register(findEnlistment(ctx, directory(o, args)), maintain);
}

async function unregisterCommand(ctx: Context, args: BStr[]): Promise<boolean> {
  const dir = directory(new Options(ctx, ["scalar unregister [<enlistment>]"]), args);
  if (dir !== null) {
    // Whoever deleted the repository can still take it off the list.
    const places = [`${ctx.abs(dir)}/src`, ctx.abs(dir)];
    if (!places.some((p) => exists(ctx.fs, `${p}/.git`))) {
      const ok = [];
      for (const p of places) ok.push(await forget(ctx, p));
      return ok.every(Boolean);
    }
  }
  return unregister(findEnlistment(ctx, dir));
}

async function run(ctx: Context, args: BStr[]): Promise<boolean> {
  const o = new Options(ctx, [`scalar run <task> [<enlistment>]\nTasks:\n${TASKS.map(([name]) => `\t${name}\n`).join("")}`]);
  const [name, dir, extra] = o.parse(args);
  if (name === undefined || extra !== undefined) throw o.usageError();
  const tasks = name === "all" ? TASKS : TASKS.filter((t) => t[0] === name);
  if (!tasks.length) throw o.usageError(`no such task: '${name}'`);
  const e = findEnlistment(ctx, dir ?? null);
  for (const [, task] of tasks) {
    const ok = task === null ? await register(e) : (await git(ctx, ["maintenance", "run", "--task", task], e.workTree)).status === 0;
    if (!ok) return false;
  }
  return true;
}

async function reconfigure(ctx: Context, args: BStr[]): Promise<boolean> {
  let all = false;
  let maintenance: BStr = "enable";
  const o = new Options(ctx, ["scalar reconfigure [--maintenance=(enable|disable|keep)] [--all | <enlistment>]"]);
  o.bool("a,all", "reconfigure all registered enlistments", (v) => (all = v));
  o.str("maintenance", "(enable|disable|keep)", "signal how to adjust background maintenance", (v) => (maintenance = v ?? "enable"), { hint: "(enable|disable|keep)" });
  const dir = directory(o, args);
  if (all && dir !== null) throw o.usageFatal("--all or <enlistment>, but not both");
  if (!["enable", "disable", "keep"].includes(maintenance)) throw fatal(`unknown mode for --maintenance option: ${maintenance}`);
  if (!all) return configureRepository(findEnlistment(ctx, dir).repo);
  let ok = true;
  const dirs = protectedConfig(ctx).entries.filter((e) => e.key === "scalar.repo").map((e) => {
    if (e.value === null) throw missingValue(e);
    return e.value;
  });
  for (const place of dirs) {
    const found = await registered(ctx, place);
    if (found === "gone") continue;
    if (found === "broken") {
      ctx.warning(`to unregister this repository from Scalar, run\n\tgit config --global --unset --fixed-value scalar.repo "${place}"`);
      ok = false;
      continue;
    }
    if (configureRepository(found.repo) && maintenance !== "keep") await setMaintenance(found, maintenance === "enable");
  }
  return ok;
}

/** Open an enlistment from the list and say what is wrong with it, if anything. */
async function registered(ctx: Context, dir: BStr): Promise<Enlistment | "gone" | "broken"> {
  if (!ctx.fs.lstat(dir)) {
    if (await forgetStale(ctx, dir)) ctx.warning(`removed stale scalar.repo '${dir}'`);
    else ctx.warning(`could not remove stale scalar.repo '${dir}'`);
    return "gone";
  }
  if (!isDirectory(ctx.fs, dir)) {
    ctx.warning(`could not switch to '${dir}': ${strerror({ code: "ENOTDIR" })}`);
    return "broken";
  }
  try {
    return enlistmentAt(ctx, dir);
  } catch (e) {
    if (!(e instanceof GitError)) throw e;
    if (e.code === "NOT_A_REPOSITORY" || e.code === "INVALID_ARGUMENT") ctx.warning(`repository not found in '${dir}'`);
    else if (e.code === "UNSAFE_REPOSITORY") ctx.warning(`repository at '${dir}' has different owner`);
    else if (e.code === "UNSUPPORTED") {
      ctx.warning(`ignoring git dir '.git': ${e.message}`);
      ctx.warning(`repository at '${dir}' has a format issue`);
    } else throw e;
    return e.code === "INVALID_ARGUMENT" ? "gone" : "broken";
  }
}

const forgetStale = async (ctx: Context, dir: BStr): Promise<boolean> => (await git(ctx, ["config", "--global", "--unset", "--fixed-value", "scalar.repo", dir])).status === 0;

async function remove(ctx: Context, args: BStr[]): Promise<boolean> {
  const o = new Options(ctx, ["scalar delete <enlistment>"]);
  const dir = directory(o, args);
  if (dir === null) throw o.usageError();
  const e = findEnlistment(ctx, dir);
  if (isInside(e.workTree, ctx.cwd)) return complain(ctx, "refusing to delete current working directory");
  if (!(await unregister(e))) return complain(ctx, "failed to unregister repository");
  tellDaemon(e.repo, "quit");
  e.repo.close();
  try {
    if (e.root === ctx.cwd) removeTree(ctx.fs, e.workTree);
    else removeTree(ctx.fs, e.root);
  } catch (f) {
    if (!isErrno(f)) throw f;
    return complain(ctx, "failed to delete enlistment directory");
  }
  return e.root === ctx.cwd ? complain(ctx, "failed to delete enlistment directory") : true;
}

function diagnose(ctx: Context, args: BStr[]): boolean {
  const { repo, root } = findEnlistment(ctx, directory(new Options(ctx, ["scalar diagnose [<enlistment>]"]), args));
  const stamp = formatDate({ time: ctx.clock.now(), tz: 0 }, { type: "strftime", local: true, format: "%Y%m%d_%H%M%S" }, ctx.clock);
  writeDiagnostics(ctx, repo, `${root}/.scalarDiagnostics/git-diagnostics-${stamp}.zip`, "all");
  return true;
}

async function help(ctx: Context, args: BStr[]): Promise<boolean> {
  const o = new Options(ctx, ["scalar help"]);
  if (o.parse(args).length) throw o.usageError();
  return (await git(ctx, ["help", "scalar"])).status === 0;
}

function version(ctx: Context, args: BStr[]): boolean {
  let build = false;
  const o = new Options(ctx, ["scalar verbose [-v | --verbose] [--build-options]"]);
  o.bool("v,verbose", "include Git version", () => {});
  o.bool("build-options", "include Git's build options", (v) => (build = v));
  if (o.parse(args).length) throw o.usageError();
  ctx.err(`${versionText(ctx, build)}\n`);
  return true;
}
