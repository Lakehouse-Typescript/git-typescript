import type { Invocation } from "../cli/command.js";
import { runGit } from "../cli/nested.js";
import { Options } from "../cli/options.js";
import { moveRefs, moveTags, refsToRewrite, SavedState } from "../filter-branch/refs.js";
import { Rewriter } from "../filter-branch/rewriter.js";
import { ShellGone, type FilterName, type Filters } from "../filter-branch/shell.js";
import type { Context } from "../context.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { ExitError, fatal } from "../util/errors.js";
import { exists, removeTree } from "../util/fsutil.js";
import { uncommittedChanges } from "../worktree/unclean.js";

const USAGE = `git filter-branch [--setup <command>] [--subdirectory-filter <directory>]
[--env-filter <command>] [--tree-filter <command>]
[--index-filter <command>] [--parent-filter <command>]
[--msg-filter <command>] [--commit-filter <command>]
[--tag-name-filter <command>] [--prune-empty]
[--original <namespace>] [-d <directory>] [-f | --force]
[--state-branch <branch>] [--] [<rev-list-options>...]`;

const WARNING = `WARNING: git-filter-branch has a glut of gotchas generating mangled history
	 rewrites.  Hit Ctrl-C before proceeding to abort, then use an
	 alternative filtering tool such as 'git filter-repo'
	 (https://github.com/newren/git-filter-repo/) instead.  See the
	 filter-branch manual page for more details; to squelch this warning,
	 set FILTER_BRANCH_SQUELCH_WARNING=1.
`;
/** Time to read that and to think again. */
const PAUSE = 10_000;

export async function filterBranch(c: Invocation): Promise<number> {
  const { ctx } = c;
  const filters: Filters = {};
  let subdirectory: BStr | null = null;
  let prune = false;
  let backup: BStr = "refs/original/";
  let dir: BStr | null = null;
  let force = false;
  let state: BStr | null = null;
  const o = new Options(ctx, [USAGE.replaceAll("\n", "\n                  ")]);
  const filter = (name: FilterName, option: string, help: string): unknown => o.str(option, "command", help, (v) => (filters[name] = v!), { noNeg: true });
  filter("setup", "setup", "run once before the first commit");
  o.str("subdirectory-filter", "directory", "make a directory the root of the project", (v) => (subdirectory = v), { noNeg: true });
  filter("env", "env-filter", "change author, committer and dates");
  filter("tree", "tree-filter", "change the files");
  filter("index", "index-filter", "change the index");
  filter("parent", "parent-filter", "change the list of parents");
  filter("msg", "msg-filter", "change the message");
  filter("commit", "commit-filter", "make the commit instead of git commit-tree");
  filter("tag_name", "tag-name-filter", "find new names for tags of rewritten commits");
  o.flag("prune-empty", "leave out commits that change nothing any more", () => (prune = true));
  o.str("original", "namespace", "where to keep the original refs", (v) => (backup = v!.replace(/\/*$/, "/")), { noNeg: true });
  o.str("d", "directory", "temporary directory to work in", (v) => (dir = v), { noNeg: true });
  o.flag("f,force", "replace the temporary directory and refs of an earlier run", () => (force = true));
  o.str("state-branch", "branch", "keep the result for later runs on this branch", (v) => (state = v), { noNeg: true });
  o.flag("remap-to-ancestor", "move refs to the nearest rewritten ancestor", () => {}, { hidden: true });
  const rest = o.parse(c.args, { stopAtNonOption: true });
  if (prune && filters.commit !== undefined) throw refuse(ctx, "Cannot set --prune-empty and --commit-filter at the same time");
  if (!backup.startsWith("refs/")) throw fatal(`'${backup}' is not below refs/`);

  const { repo } = c;
  if (!repo.bare) {
    repo.requireWorkTree();
    if (repo.prefix !== "") throw refuse(ctx, "You need to run this command from the toplevel of the working tree.");
    const { files, index } = uncommittedChanges(repo);
    if (files) ctx.err("Cannot rewrite branches: You have unstaged changes.\n");
    if (index) ctx.err(files ? "Additionally, your index contains uncommitted changes.\n" : "Cannot rewrite branches: Your index contains uncommitted changes.\n");
    if (files || index) return 1;
  }
  if (!ctx.env["FILTER_BRANCH_SQUELCH_WARNING"] && !ctx.env["GIT_TEST_DISALLOW_ABBREVIATED_OPTIONS"]) {
    ctx.err(WARNING);
    ctx.stderr.flush();
    ctx.platform.sleep(PAUSE);
    ctx.err("Proceeding with filter-branch...\n\n");
  }

  const scratch = ctx.abs(dir ?? ".git-rewrite");
  if (exists(ctx.fs, scratch)) {
    if (!force) throw refuse(ctx, `${dir ?? ".git-rewrite"} already exists, please remove it`);
    removeTree(ctx.fs, scratch);
  }
  dropBackup(repo, backup, force);

  const end = rest.indexOf("--");
  const revisions = end < 0 ? rest : rest.slice(0, end);
  const rewriter = new Rewriter(repo, { filters, subdirectory, prune, scratch, revisions, paths: end < 0 ? [] : rest.slice(end + 1) });
  let status = 0;
  try {
    status = rewrite(repo, rewriter, { backup, state, tags: filters.tag_name !== undefined });
  } catch (e) {
    if (!(e instanceof ShellGone)) throw e;
    status = -1;
  } finally {
    const last = await rewriter.close();
    if (status < 0) status = last || 1;
  }
  if (status !== 0 || repo.bare) return status;
  return (await runGit(ctx, ["read-tree", "-u", "-m", "HEAD"], { stdout: "inherit" })).status;
}

function refuse(ctx: Context, why: BStr): ExitError {
  ctx.err(why + "\n");
  return new ExitError(1);
}

/** Make room for the refs as they are now. */
function dropBackup(repo: Repository, backup: BStr, force: boolean): void {
  const old = repo.refs.list(backup);
  if (!old.length) return;
  if (!force) throw refuse(repo.ctx, `Cannot create a new backup.\nA previous backup already exists in ${backup}\nForce overwriting the backup with -f`);
  const t = repo.refs.transaction();
  for (const r of old) t.delete(r.name, undefined, { noDeref: true });
  t.commit();
}

function rewrite(repo: Repository, rewriter: Rewriter, o: { backup: BStr; state: BStr | null; tags: boolean }): number {
  const { ctx } = repo;
  const refs = refsToRewrite(repo, rewriter.query);
  const saved = o.state === null ? null : new SavedState(repo, o.state);
  if (saved) refs.delete(saved.ref);
  if (!refs.size) throw refuse(ctx, "You must specify a ref to rewrite.");
  saved?.load(rewriter);
  if (rewriter.run() === 0) {
    ctx.err("Found nothing to rewrite\n");
    return 2;
  }
  for (const oid of refs.values()) rewriter.remap(oid);
  ctx.out("\n");
  moveRefs(repo, refs, rewriter, o);
  if (o.tags) moveTags(repo, rewriter, (name) => rewriter.renameTag(name));
  saved?.save(rewriter);
  return 0;
}
