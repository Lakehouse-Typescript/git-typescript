import type { Config } from "../config/config.js";
import type { Context } from "../context.js";
import type { BStr } from "../util/bytes.js";
import { ExitError, GitError } from "../util/errors.js";
import { readText } from "../util/fsutil.js";

type Which = "editor" | "sequence";

/** Whose editor to run: a repository, or what stands in for it outside of one. */
export interface EditorHost {
  readonly ctx: Context;
  readonly config: Config;
  readonly workTree: BStr | null;
}

function dumbTerminal(env: Record<string, BStr>): boolean {
  const t = env["TERM"];
  return t === undefined || t === "dumb";
}

/** The editor to use, or null when the terminal cannot show one. */
export function editorCommand(repo: EditorHost | null, which: Which = "editor", env = repo?.ctx.env ?? {}): BStr | null {
  const config = (key: BStr): BStr | null => (repo ? repo.config.path(key, repo.ctx) : null);
  if (which === "sequence") {
    const s = env["GIT_SEQUENCE_EDITOR"] ?? config("sequence.editor");
    if (s) return s;
  }
  const dumb = dumbTerminal(env);
  const e = env["GIT_EDITOR"] || config("core.editor") || (dumb ? null : env["VISUAL"]) || env["EDITOR"];
  if (e) return e;
  return dumb ? null : "vi";
}

/** Let the user edit a file and return its new text. Throws when the editor fails. */
export async function launchEditor(repo: EditorHost, path: BStr, o: { which?: Which; env?: Record<string, BStr> } = {}): Promise<BStr> {
  await runEditor(repo, path, o);
  return readText(repo.ctx.fs, path) ?? "";
}

export async function runEditor(repo: EditorHost, path: BStr, o: { which?: Which; env?: Record<string, BStr> } = {}): Promise<void> {
  const { ctx } = repo;
  const editor = editorCommand(repo, o.which);
  if (editor === null) throw editorFailed("Terminal is dumb, but EDITOR unset");
  if (editor === ":") return;
  const wait = ctx.stderr.isTTY && repo.config.bool("advice.waitingforeditor", true);
  const dumb = dumbTerminal(ctx.env);
  if (wait) ctx.err(`hint: Waiting for your editor to close the file...${dumb ? "\n" : " "}`);
  const r = await ctx.runForUser([editor, path], { shell: true, cwd: repo.workTree ?? ctx.cwd, env: { ...ctx.env, ...o.env }, traceAs: { cls: "editor" } });
  if (r.error !== undefined) {
    ctx.cannotRun(editor, r.error);
    throw editorFailed(`unable to start editor '${editor}'`);
  }
  if (r.signal === "SIGINT" || r.signal === "SIGQUIT") {
    ctx.runExitHandlers();
    ctx.platform.dieOf?.(r.signal);
    throw new ExitError(r.status);
  }
  if (r.status !== 0) throw editorFailed(`there was a problem with the editor '${editor}'`);
  if (wait && !dumb) ctx.err("\r\x1b[K");
}

/** An editor that did not succeed; callers print the message with "error: " and add their own advice. */
export class EditorError extends GitError {}
const editorFailed = (msg: string): EditorError => new EditorError("ABORTED", msg, { exitCode: 1 });
