import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import { EditorError, launchEditor } from "../commit/editor.js";
import { commentLines, commentPrefix, stripSpace } from "../commit/message.js";
import { createBranch } from "../refs/branch.js";
import { deleteBranches, deleteMerged } from "../refs/branch-delete.js";
import { listBranches, type BranchListRequest } from "../refs/branch-list.js";
import { moveBranch } from "../refs/branch-move.js";
import { createBranchEverywhere } from "../refs/branch-submodules.js";
import { branchName, branchPoint, trackSetting } from "../refs/branch.js";
import { colorOption, containsOption, mergedOption, newRequest, pointsAtOption, sortOption, wantsColor } from "../refs/options.js";
import { follow, isTrackable, setUpTracking, shortBranch, unfollow, type Track } from "../refs/tracking.js";
import { remotesOf } from "../transport/remote.js";
import { adviceOn, adviceText } from "../util/advice.js";
import type { BStr } from "../util/bytes.js";
import { columnLayout } from "../util/column.js";
import { ExitError, fatal, GitError, strerror } from "../util/errors.js";
import { readText, writeText } from "../util/fsutil.js";

const USAGE = [
  "git branch [<options>] [-r | -a] [--merged] [--no-merged] [(--forked <branch>)...]",
  "git branch [<options>] [-f] [--recurse-submodules] <branch-name> [<start-point>]",
  "git branch [<options>] [-l] [<pattern>...]",
  "git branch [<options>] [-r] (-d | -D) <branch-name>...",
  "git branch [<options>] (-m | -M) [<old-branch>] <new-branch>",
  "git branch [<options>] (-c | -C) [<old-branch>] <new-branch>",
  "git branch [<options>] [-r | -a] [--points-at]",
  "git branch [<options>] [-r | -a] [--format]",
  "git branch [<options>] (--delete-merged <pattern>)... [<branch-pattern>...]",
];

export function branch(c: Invocation): number | void {
  const { ctx } = c;
  const r: BranchListRequest = { ...newRequest(), verbose: 0, abbrev: null, scope: "local", forked: [], columns: null };
  const f = r.filter;
  r.sort = c.maybeRepo?.config.list("branch.sort") ?? [];
  let quiet = false;
  let force = false;
  let list = false;
  let remove = false;
  let move = false;
  let copy = false;
  let showCurrent = false;
  let describe = false;
  let unset = false;
  let dryRun = false;
  let createReflog = false;
  let column: BStr | null | undefined;
  let upstream = null as BStr | null;
  let oldUpstream = false;
  let recurse: boolean | null = null;
  let track: Track | undefined;
  const merged: BStr[] = [];

  const p = new Options(ctx, USAGE);
  p.group("Generic options");
  p.count("v,verbose", "show hash and subject, give twice for upstream branch", () => r.verbose, (n) => (r.verbose = n));
  p.bool("q,quiet", "suppress informational messages", (v) => (quiet = v));
  p.opt("t,track", "(direct|inherit)", "set branch tracking configuration", (v, off) => {
    if (off) track = "never";
    else if (v === null || v === "direct") track = "direct";
    else if (v === "inherit") track = "inherit";
    else throw p.fail('option `--track\' expects "direct" or "inherit"');
  }, { hint: "(direct|inherit)" });
  p.bool("set-upstream", "do not use", (v) => (oldUpstream = v), { hidden: true });
  p.str("u,set-upstream-to", "upstream", "change the upstream info", (v) => (upstream = v));
  p.bool("unset-upstream", "unset the upstream info", (v) => (unset = v));
  colorOption(p, r, "use colored output");
  p.flag("r,remotes", "act on remote-tracking branches", () => (r.scope = "remote"));
  containsOption(p, c, f, "print only branches that contain the commit", "print only branches that don't contain the commit");
  p.opt("abbrev", "n", "use <n> digits to display object names", (v, off) => {
    if (off) r.abbrev = 0;
    else if (v === null) r.abbrev = null;
    else {
      if (!/^\s*[+-]?\d+/.test(v)) throw p.fail("option `abbrev' expects a numerical value");
      const n = Number.parseInt(v, 10);
      r.abbrev = n === 0 ? 0 : Math.max(4, n);
    }
  });
  p.group("Specific git-branch actions:");
  p.flag("a,all", "list both remote-tracking and local branches", () => (r.scope = "all"));
  p.bool("d,delete", "delete fully merged branch", (v) => (remove = v));
  p.flag("D", "delete branch (even if not merged)", () => (remove = force = true));
  p.bool("m,move", "move/rename a branch and its reflog", (v) => (move = v));
  p.flag("M", "move/rename a branch, even if target exists", () => (move = force = true));
  p.bool("omit-empty", "do not output a newline after empty formatted refs", (v) => (r.omitEmpty = v));
  p.bool("c,copy", "copy a branch and its reflog", (v) => (copy = v));
  p.flag("C", "copy a branch, even if target exists", () => (copy = force = true));
  p.bool("l,list", "list branch names", (v) => (list = v));
  p.bool("show-current", "show current branch name", (v) => (showCurrent = v));
  p.bool("create-reflog", "create the branch's reflog", (v) => (createReflog = v));
  p.bool("edit-description", "edit the description for the branch", (v) => (describe = v));
  p.str("delete-merged", "pattern", "delete merged branches whose upstream matches <pattern> (repeatable)", (v) => merged.push(v!), { noNeg: true });
  p.bool("dry-run", "with --delete-merged, only print which branches would be deleted", (v) => (dryRun = v));
  p.bool("f,force", "force creation, move/rename, deletion", (v) => (force = v));
  mergedOption(p, c, f, "print only branches that are merged", "print only branches that are not merged");
  p.str("forked", "branch", "print only branches whose upstream matches <branch> (repeatable)", (v) => r.forked.push(v!), { noNeg: true });
  p.opt("column", "style", "list branches in columns", (v, off) => (column = off ? "never" : v), { hint: "<style>" });
  sortOption(p, r);
  pointsAtOption(p, c, f, "print only branches of the object");
  p.bool("i,ignore-case", "sorting and filtering are case insensitive", (v) => (f.ignoreCase = v));
  p.bool("recurse-submodules", "recurse through submodules", (v) => (recurse = v));
  p.str("format", "format", "format to use for the output", (v) => (r.format = v));
  const args = p.parse(c.args);

  const { repo } = c;
  const { config } = repo;
  trackSetting(repo, undefined);
  const color = wantsColor(repo, r, ["color.branch", "color.ui"]);
  const layout = columnLayout(ctx, repo, "branch", column);
  const current = repo.headRef();
  if (current !== null && !current.startsWith("refs/heads/")) throw fatal("HEAD not found below refs/heads!");
  const head = current === null ? null : shortBranch(current);

  const nothingElse = !remove && !move && !copy && !describe && upstream === null && !showCurrent && !unset && !merged.length;
  if (nothingElse && args.length === 0) list = true;
  if (f.contains || f.noContains || f.merged || f.noMerged || f.pointsAt?.length || r.forked.length) list = true;
  const actions = [remove, move, copy, describe, upstream !== null, showCurrent, unset, list, merged.length > 0].filter(Boolean).length;
  if (actions > 1) throw p.usageError();
  if (dryRun && !merged.length) throw fatal("--dry-run requires --delete-merged", "INVALID_ARGUMENT");
  const propagate = config.bool("submodule.propagatebranches", false);
  if (recurse) {
    if (!propagate) throw fatal("branch with --recurse-submodules can only be used if submodule.propagateBranches is enabled", "UNSUPPORTED");
    if (actions) throw fatal("--recurse-submodules can only be used to create branches", "INVALID_ARGUMENT");
  }

  if (merged.length) return deleteMerged(repo, merged, args, { quiet, dryRun }) ? 0 : 1;
  if (remove) {
    if (!args.length) throw fatal("branch name required", "INVALID_ARGUMENT");
    if (r.scope === "all") throw fatal("cannot use -a with -d", "INVALID_ARGUMENT");
    return deleteBranches(repo, args, { force, quiet, remote: r.scope === "remote" }) ? 0 : 1;
  }
  if (showCurrent) {
    if (head !== null) ctx.out(head + "\n");
    return;
  }
  if (list) {
    c.page();
    f.patterns = args;
    if (r.verbose && column !== undefined && layout.enabled) throw fatal("options '--column' and '--verbose' cannot be used together", "INVALID_ARGUMENT");
    if (layout.enabled && !r.verbose) r.columns = layout;
    listBranches(repo, r, color);
    return;
  }

  const attached = (what: string): BStr => {
    if (head === null) throw fatal(what, "INVALID_ARGUMENT");
    return head;
  };
  if (describe) {
    if (args.length > 1) throw fatal("cannot edit description of more than one branch", "INVALID_ARGUMENT");
    const name = args.length ? (branchName(repo, args[0]!) ?? args[0]!) : attached("cannot give description to detached HEAD");
    return editDescription(c, name, name === head);
  }
  if (move || copy) {
    if (args.length === 0) throw fatal("branch name required", "INVALID_ARGUMENT");
    if (args.length > 2) throw fatal(`too many arguments for a ${copy ? "copy" : "rename"} operation`, "INVALID_ARGUMENT");
    const from = args.length === 2 ? args[0]! : attached(`cannot ${copy ? "copy" : "rename"} the current branch while not on any`);
    moveBranch(repo, from, args[args.length - 1]!, { copy, force });
    return;
  }
  /** The branch whose upstream changes: the one named, else the current one. */
  const target = (doing: string): BStr => {
    const text = args[0] ?? "";
    const name = text === "" ? null : (branchName(repo, text) ?? text);
    if (name !== null && name !== "HEAD") return name;
    return attached(`could not ${doing} when it does not point to any branch`);
  };
  if (upstream !== null) {
    if (args.length > 1) throw fatal("too many arguments to set new upstream", "INVALID_ARGUMENT");
    const name = target(`set upstream of HEAD to ${upstream}`);
    if (!repo.refs.exists(`refs/heads/${name}`)) {
      if (args.length && adviceOn(ctx, config, "setUpstreamFailure") && remotesOf(repo).known(upstream) && repo.refs.exists(`refs/remotes/${upstream}/${name}`) && !upstream.includes("/")) {
        const advice = adviceText(ctx, config, "setUpstreamFailure", `Did you mean to use: git branch --set-upstream-to=${upstream}/${name}?`);
        throw new GitError("INVALID_ARGUMENT", "--set-upstream-to takes a single <remote>/<branch> argument", { advice });
      }
      throw fatal(name === head ? `no commit on branch '${name}' yet` : `branch '${name}' does not exist`, "REF_NOT_FOUND");
    }
    setUpTracking(repo, name, branchPoint(repo, upstream, true).ref!, "direct", quiet);
    return;
  }
  if (unset) {
    if (args.length > 1) throw fatal("too many arguments to unset upstream", "INVALID_ARGUMENT");
    const name = target("unset upstream of HEAD");
    if (!config.has(`branch.${name}.merge`)) throw fatal(`branch '${name}' has no upstream information`, "NOT_FOUND");
    unfollow(repo, name);
    return;
  }
  if (args.length > 2) throw p.usageError();
  if (r.scope !== "local") {
    throw fatal("the -a, and -r, options to 'git branch' do not take a branch name.\nDid you mean to use: -a|-r --list <pattern>?", "INVALID_ARGUMENT");
  }
  if (oldUpstream) throw fatal("the '--set-upstream' option is no longer supported. Please use '--track' or '--set-upstream-to' instead", "UNSUPPORTED");
  const start = args[1] ?? head ?? "HEAD";
  const o = { force, quiet, createReflog, track };
  if (recurse || (propagate && config.bool("submodule.recurse", false))) createBranchEverywhere(repo, args[0]!, start, o);
  else createBranch(repo, args[0]!, start, o);
}

function editDescription(c: Invocation, name: BStr, isCurrent: boolean): number {
  const { ctx, repo } = c;
  if (!repo.refs.exists(`refs/heads/${name}`)) {
    ctx.error(isCurrent ? `no commit on branch '${name}' yet` : `no branch named '${name}'`);
    return 1;
  }
  const key = `branch.${name}.description`;
  const prefix = commentPrefix(repo);
  const old = repo.config.get(key) ?? "";
  const notes = `Please edit the description for the branch\n  ${name}\nLines starting with '${prefix}' will be stripped.\n`;
  const file = repo.gitPath("EDIT_DESCRIPTION");
  writeText(ctx.fs, file, (old === "" || old.endsWith("\n") ? old : old + "\n") + (old === "" ? "\n" : "") + commentLines(notes, prefix));
  try {
    launchEditor(repo, file);
  } catch (e) {
    if (!(e instanceof EditorError)) throw e;
    ctx.error(e.message);
    return 1;
  }
  const edited = readText(ctx.fs, file);
  if (edited === null) {
    ctx.error(`could not read file '${repo.show(file)}': ${strerror({ code: "ENOENT" })}`);
    return 1;
  }
  const text = stripSpace(edited, prefix);
  try {
    repo.configFile.edit(key, text === "" ? null : text, { all: true });
  } catch (e) {
    if (!(e instanceof GitError)) throw e;
    throw new GitError(e.code, `could not set '${key}' to '${text}'`, { cause: e, detail: e.message });
  }
  repo.reloadConfig();
  return 0;
}
