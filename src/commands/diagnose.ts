import type { Invocation } from "../cli/command.js";
import { Options, USAGE } from "../cli/options.js";
import { editorCommand, EditorError, runEditor } from "../commit/editor.js";
import type { Context } from "../context.js";
import { writeDiagnostics, type DiagnosticsMode } from "../diagnostics.js";
import { HOOK_EVENTS, hookExists } from "../hook-list.js";
import { protectedConfig } from "../setup.js";
import { unbin, type BStr } from "../util/bytes.js";
import { formatDate } from "../util/date.js";
import { ExitError, fatal, isErrno, strerror } from "../util/errors.js";
import { mkdirs } from "../util/fsutil.js";
import { dirname } from "../util/paths.js";
import { versionText } from "../version.js";

const QUESTIONS = `Thank you for filling out a Git bug report!
Please answer the following questions to help us understand your issue.

What did you do before the bug happened? (Steps to reproduce your issue)

What did you expect to happen? (Expected behavior)

What happened instead? (Actual behavior)

What's different between what you expected and what actually happened?

Anything else you want to add:

Please review the rest of the bug report below.
You can delete any lines you don't wish to share.
`;
const BUGREPORT_USAGE = ["git bugreport [(-o | --output-directory) <path>]", "[(-s | --suffix) <format> | --no-suffix]", "[--diagnose[=<mode>]]"];
const DEFAULT_SUFFIX = "%Y-%m-%d-%H%M";

interface Target {
  directory: BStr | null;
  suffix: BStr | null;
}

/** Path of an output file, named after the time by the suffix. */
function fileName(ctx: Context, t: Target, name: string, extension: string): BStr {
  const now = ctx.clock.now();
  const suffix = t.suffix === null ? "" : "-" + formatDate({ time: now, tz: 0 }, { type: "strftime", local: true, format: t.suffix }, ctx.clock);
  const directory = t.directory ? (t.directory.endsWith("/") ? t.directory : t.directory + "/") : "";
  return `${directory}${name}${suffix}${extension}`;
}

export function diagnose(c: Invocation): number {
  const { ctx } = c;
  const target: Target = { directory: null, suffix: DEFAULT_SUFFIX };
  let mode: DiagnosticsMode = "stats";
  const o = new Options(ctx, ["git diagnose [(-o | --output-directory) <path>] [(-s | --suffix) <format>]\n             [--mode=<mode>]"]);
  o.str("o,output-directory", "path", "specify a destination for the diagnostics archive", (v) => (target.directory = v));
  o.str("s,suffix", "format", "specify a strftime format suffix for the filename", (v) => (target.suffix = v));
  o.call("mode", "(stats|all)", "specify the content of the diagnostic archive", (v) => {
    if (v !== "stats" && v !== "all") throw o.fail(`invalid --mode value '${v}'`);
    mode = v;
  }, { noNeg: true, hint: "(stats|all)" });
  o.parse(c.args);
  writeDiagnostics(ctx, c.maybeRepo, fileName(ctx, target, "git-diagnostics", ".zip"), mode);
  return 0;
}

/** Collect facts and questions in a file and let the user edit it. */
export async function bugreport(c: Invocation): Promise<number> {
  const { ctx, maybeRepo: repo } = c;
  const target: Target = { directory: null, suffix: DEFAULT_SUFFIX };
  let mode: DiagnosticsMode | null = null;
  const o = new Options(ctx, [BUGREPORT_USAGE.join("\n" + " ".repeat("git bugreport ".length))]);
  o.opt("diagnose", "mode", "create an additional zip archive of detailed diagnostics (default 'stats')", (v, off) => {
    if (v !== null && v !== "stats" && v !== "all") throw o.fail(`invalid --diagnose value '${v}'`);
    mode = off ? null : (v ?? "stats");
  });
  o.str("o,output-directory", "path", "specify a destination for the bugreport file(s)", (v) => (target.directory = v));
  o.str("s,suffix", "format", "specify a strftime format suffix for the filename(s)", (v) => (target.suffix = v));
  const [extra] = o.parse(c.args);
  if (extra !== undefined) {
    ctx.error(`unknown argument \`${extra}'`);
    ctx.err(`usage: ${BUGREPORT_USAGE.join("\n" + " ".repeat("git bugreport ".length))}\n`);
    throw new ExitError(USAGE);
  }
  if (mode !== null) writeDiagnostics(ctx, repo, fileName(ctx, target, "git-diagnostics", ".zip"), mode);

  const path = fileName(ctx, target, "git-bugreport", ".txt");
  const file = ctx.abs(path);
  const config = repo?.config ?? protectedConfig(ctx);
  const { system, release, version, machine, runtime } = ctx.platform.facts();
  const hooks = repo ? [...HOOK_EVENTS].sort().filter((e) => hookExists({ ctx, config, repo }, e)).map((e) => e + "\n").join("") : "not run from a git repository - no hooks to show\n";
  const report = `${QUESTIONS}

[System Info]
git version:
${versionText(ctx, true)}uname: ${system} ${release} ${version} ${machine}
compiler info: TypeScript for ${runtime[0]?.join(" ") ?? "the browser"}
$SHELL (typically, interactive shell): ${ctx.env["SHELL"] ?? "<unset>"}


[Enabled Hooks]
${hooks}`;
  try {
    mkdirs(ctx.fs, dirname(file));
  } catch (e) {
    if (!isErrno(e, "ENOTDIR")) throw fatal(`could not create leading directories for '${path}': ${strerror(e)}`);
  }
  try {
    ctx.fs.writeFile(file, unbin(report), { flag: "wx" });
  } catch (e) {
    throw fatal(`unable to create '${path}': ${strerror(e)}`);
  }
  ctx.err(`Created new report at '${path}'.\n`);
  const host = { ctx, config, workTree: repo?.workTree ?? null };
  if (!ctx.canSpawn && editorCommand(host) !== ":") return 0;
  try {
    await runEditor(host, file);
  } catch (e) {
    if (!(e instanceof EditorError)) throw e;
    ctx.error(e.message);
    return e.exitCode;
  }
  return 0;
}
