import { applyArguments } from "../apply/arguments.js";
import { Applier } from "../apply/engine.js";
import { runEditor } from "../commit/editor.js";
import { diffFiles } from "../diff/compare.js";
import { DiffOptions } from "../diff/options.js";
import { prepareDiff, runDiff } from "../diff/run.js";
import type { Repository } from "../repository.js";
import { requirePath } from "../revision/arguments.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { readText, writeText } from "../util/fsutil.js";
import { MemoryOutput } from "../util/io.js";
import { WorkTree } from "./worktree.js";

/** Let the user edit all unstaged changes as one patch, and stage what is left of it: `add -e`. */
export async function stageEdited(repo: Repository, paths: readonly BStr[]): Promise<void> {
  const { ctx } = repo;
  paths.forEach((p, i) => requirePath(repo, p, i === 0));
  const file = repo.gitPath("ADD_EDIT.patch");
  const shown = repo.shownGitPath("ADD_EDIT.patch");
  writeText(ctx.fs, file, unstaged(repo, paths));
  try {
    await runEditor(repo, file);
  } catch (e) {
    ctx.error((e as Error).message);
    throw fatal("editing patch failed");
  }
  const text = readText(ctx.fs, file);
  if (text === null) throw fatal(`could not stat '${shown}': No such file or directory`);
  if (text === "") throw fatal("empty patch. aborted");
  const { options } = applyArguments(ctx, repo.config, ["--recount", "--cached"]);
  options.prefix = "";
  if (new Applier(ctx, repo, options, repo.config).run([{ name: shown, text }]) !== 0) throw fatal(`could not apply '${shown}'`);
  ctx.fs.unlink(file);
}

function unstaged(repo: Repository, paths: readonly BStr[]): BStr {
  const ix = repo.readIndex();
  const d = new DiffOptions(repo);
  const out = new MemoryOutput();
  d.loadBasicConfig(repo.config);
  d.recursive = true;
  d.itaInvisible = false;
  d.ignoreSubmodules = "dirty";
  d.context = 7;
  d.color = "never";
  d.output = out;
  d.addFormat("patch");
  const cx = prepareDiff(repo, d, paths);
  runDiff(diffFiles(repo, ix, new WorkTree(repo, () => ix), d), d, cx);
  return out.text();
}
