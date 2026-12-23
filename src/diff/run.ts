import type { Context } from "../context.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { strerror, fatal } from "../util/errors.js";
import { FdOutput, type Output } from "../util/io.js";
import { followable } from "../revision/follow.js";
import { Pathspec } from "../worktree/pathspec.js";
import { WorkTree } from "../worktree/worktree.js";
import { diffcore } from "./diffcore.js";
import type { DiffOptions } from "./options.js";
import { showDiff, type ShowContext } from "./output.js";
import type { DiffPair } from "./types.js";

/** Steps every command that prints differences goes through. */

/** Where the output goes: standard output, or the file given with --output. */
export function diffOutput(ctx: Context, opts: DiffOptions): Output {
  if (opts.output) return opts.output;
  if (opts.outputFile === null) return (opts.output = ctx.stdout);
  const name = opts.outputFile;
  try {
    const out = new FdOutput(ctx.fs, ctx.fs.open(ctx.abs(name), "w", 0o666), false);
    if (opts.color === "auto") opts.color = "never";
    ctx.onExit(() => {
      out.flush();
      ctx.fs.close(out.fd);
    });
    return (opts.output = out);
  } catch (e) {
    throw fatal(`could not open '${name}' for writing: ${strerror(e)}`);
  }
}

/** Take over the paths, settle the options and open the output. */
export function prepareDiff(repo: Repository, opts: DiffOptions, paths: readonly BStr[]): ShowContext {
  const wt = repo.workTree === null ? null : new WorkTree(repo);
  if (paths.length) opts.pathspec = Pathspec.parse(repo, paths, {}, wt ? () => wt.converter().attributes : undefined);
  if (opts.follow) followable(repo, paths, true);
  opts.finish();
  return { wt, out: diffOutput(repo.ctx, opts) };
}

export function runDiff(pairs: DiffPair[], opts: DiffOptions, cx: ShowContext): void {
  showDiff(diffcore(pairs, opts, cx), opts, cx);
}
