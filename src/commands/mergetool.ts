import type { Invocation } from "../cli/command.js";
import { execPath } from "../cli/install.js";
import { byOrderFile } from "../diff/diffcore.js";
import { conflictedPaths, Rerere } from "../merge/rerere.js";
import { ToolSession } from "../merge/tool-session.js";
import { Repository } from "../repository.js";
import { Toolbox, type ChosenTool } from "../tools/toolbox.js";
import type { BStr } from "../util/bytes.js";
import { quotePath } from "../util/quote.js";
import { Pathspec } from "../worktree/pathspec.js";
import { ask } from "../worktree/prompt.js";

const USAGE = "usage: git mergetool [--tool=tool] [--tool-help] [-y|--no-prompt|--prompt] [-g|--gui|--no-gui] [-O<orderfile>] [file to merge] ...\n";

interface Request {
  tool: BStr | null;
  gui: boolean | null;
  prompt: boolean | null;
  orderFile: BStr | null;
  files: BStr[];
}

/** Null when the arguments make no sense. */
function readArguments(args: readonly BStr[]): Request | "help" | "list" | null {
  const r: Request = { tool: null, gui: null, prompt: null, orderFile: null, files: [] };
  let i = 0;
  for (; i < args.length; i++) {
    const a = args[i]!;
    if (a === "-t" || a === "--tool") {
      const value = args[++i];
      if (value === undefined) return null;
      r.tool = value;
    } else if (a.startsWith("--tool=")) r.tool = a.slice(7);
    else if (a === "--tool-help") return "list";
    else if (a === "-h") return "help";
    else if (a === "-g" || a === "--gui") r.gui = true;
    else if (a === "--no-gui") r.gui = false;
    else if (a === "-y" || a === "--no-prompt") r.prompt = false;
    else if (a === "--prompt") r.prompt = true;
    else if (a.startsWith("-O")) r.orderFile = a.slice(2) || null;
    else if (a === "--") {
      i++;
      break;
    } else if (a.startsWith("-")) return null;
    else break;
  }
  r.files = args.slice(i);
  return r;
}

/** The unmerged paths to work on, in the order the user wants. */
function pathsToMerge(repo: Repository, r: Request): BStr[] {
  const ix = repo.readIndex();
  const { text, other } = conflictedPaths(ix);
  const all = [...text, ...other].sort();
  let wanted: (path: BStr) => boolean = () => true;
  if (r.files.length) {
    const spec = Pathspec.parse(repo, r.files);
    wanted = (path) => spec.matches(path);
  } else {
    // What a recorded resolution has settled needs no more attention.
    const remaining = Rerere.open(repo, false)?.remaining(ix);
    if (remaining) wanted = (path) => remaining.includes(path);
  }
  const order = r.orderFile ?? repo.config.path("diff.orderfile", repo.ctx);
  const list = all.filter(wanted);
  return order === null ? list : byOrderFile(repo, order, list, (p) => p);
}

export async function mergetool(c: Invocation): Promise<number> {
  const { ctx } = c;
  const r = readArguments(c.args);
  if (r === null) {
    ctx.err(USAGE);
    return 1;
  }
  if (r === "help") {
    ctx.out(USAGE);
    return 0;
  }
  if (r === "list") {
    const { config, workTree } = c.maybeRepo ?? Repository.absent(ctx);
    ctx.out(new Toolbox(ctx, config, "merge", workTree ?? ctx.cwd).help());
    return 0;
  }
  const { repo } = c;
  const { config } = repo;
  if (repo.workTree === null || repo.layout.prefix === null) {
    ctx.err(`fatal: ${execPath(ctx)}/git-mergetool cannot be used without a working tree.\n`);
    return 1;
  }
  const toolbox = new Toolbox(ctx, config, "merge", repo.workTree);
  const tool: ChosenTool = r.tool ? { name: r.tool, guessed: false } : toolbox.choose(r.gui);
  const paths = pathsToMerge(repo, r);
  if (!paths.length) {
    ctx.out("No files need merging\n");
    return 0;
  }
  const session = new ToolSession(repo, toolbox, {
    tool,
    prompt: tool.guessed || (r.prompt ?? toolbox.flag("mergetool.prompt") ?? false),
    keepBackup: toolbox.flag("mergetool.keepbackup") ?? true,
    keepTemporaries: toolbox.flag("mergetool.keeptemporaries") ?? false,
    writeToTemp: toolbox.flag("mergetool.writetotemp") ?? false,
    hideResolved: toolbox.flag(`mergetool.${tool.name}.hideresolved`) ?? toolbox.flag("mergetool.hideresolved") ?? false,
  });
  ctx.out(`Merging:\n${paths.map((p) => `${quotePath(p, false)}\n`).join("")}`);
  for (const [i, path] of paths.entries()) {
    ctx.out("\n");
    // Going on after a failure is the user's decision, so only the last one counts.
    if (!(await session.resolve(path)) && (i === paths.length - 1 || !goesOn(c))) return 1;
  }
  return 0;
}

function goesOn({ ctx }: Invocation): boolean {
  for (;;) {
    const answer = ask(ctx, "Continue merging other unresolved paths [y/n]? ");
    if (answer === null || /^n/i.test(answer)) return false;
    if (/^y/i.test(answer)) return true;
  }
}
