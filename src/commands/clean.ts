import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { chooseCleanable } from "../worktree/clean-menu.js";
import { Cleaner, findCleanable, type CleanRequest } from "../worktree/clean.js";
import { Pathspec } from "../worktree/pathspec.js";

export function clean(c: Invocation): number {
  let quiet = false;
  let dryRun = false;
  let force = 0;
  let interactive = false;
  let dirs = false;
  let too = false;
  let only = false;
  const exclude: BStr[] = [];
  const o = new Options(c.ctx, ["git clean [-d] [-f] [-i] [-n] [-q] [-e <pattern>] [-x | -X] [--] [<pathspec>...]"])
    .bool("q,quiet", "do not print names of files removed", (v) => (quiet = v))
    .bool("n,dry-run", "dry run", (v) => (dryRun = v))
    .count("f,force", "force", () => force, (n) => (force = n), { complete: "never" })
    .bool("i,interactive", "interactive cleaning", (v) => (interactive = v))
    .flag("d", "remove whole directories", () => (dirs = true))
    .call("e,exclude", "pattern", "add <pattern> to ignore rules", (v) => exclude.push(v!), { noNeg: true })
    .flag("x", "remove ignored files, too", () => (too = true))
    .flag("X", "remove only ignored files", () => (only = true));
  const words = o.parse(c.args);
  const { repo } = c;
  if (!interactive && !dryRun && force === 0 && repo.config.bool("clean.requireforce", true)) {
    throw fatal("clean.requireForce is true and -f not given: refusing to clean");
  }
  if (too && only) throw fatal("options '-x' and '-X' cannot be used together");
  const repositories = force > 1;
  const r: CleanRequest = { dirs: dirs || words.length > 0, ignored: too ? "too" : only ? "only" : "keep", exclude, repositories, spec: Pathspec.parse(repo, words, { preferCwd: true }) };
  let items = findCleanable(repo, repo.readIndex(), r);
  const cleaner = new Cleaner(repo, { dryRun, quiet, repositories });
  if (interactive) items = chooseCleanable(repo, cleaner, items);
  for (const i of items) cleaner.remove(i);
  return cleaner.failed ? 1 : 0;
}
