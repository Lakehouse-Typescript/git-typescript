import { parseBool } from "../config/config.js";
import { runHook } from "../hooks.js";
import { isNullOid, type Oid } from "../objects/hash.js";
import { isValidRefName } from "../refs/names.js";
import type { Repository } from "../repository.js";
import { isAncestor } from "../revision/graph.js";
import { innerGit } from "../transport/inner.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { resolve } from "../util/paths.js";
import { listWorktrees, type LinkedWorktree } from "../worktree/linked.js";
import { isDelete, type PushCommand } from "./push-commands.js";

type Action = "ignore" | "warn" | "refuse" | "default" | "update";

export interface Messages {
  error(msg: BStr): void;
  warning(msg: BStr): void;
}

const CURRENT_HELP = `By default, updating the current branch in a non-bare repository
is denied, because it will make the index and work tree inconsistent
with what you pushed, and will require 'git reset --hard' to match
the work tree to HEAD.

You can set the 'receive.denyCurrentBranch' configuration variable
to 'ignore' or 'warn' in the remote repository to allow pushing into
its current branch; however, this is not recommended unless you
arranged to update its work tree to match what you pushed in some
other way.

To squelch this message and still keep the default behaviour, set
'receive.denyCurrentBranch' configuration variable to 'refuse'.`;

const DELETE_HELP = `By default, deleting the current branch is denied, because the next
'git clone' won't result in any file checked out, causing confusion.

You can set 'receive.denyDeleteCurrent' configuration variable to
'warn' or 'ignore' in the remote repository to allow deleting the
current branch, with or without a warning message.

To squelch this message, you can set it to 'refuse'.`;

/** The receive.deny* settings, and keeping a checked out branch in step. */
export class PushRules {
  private readonly current: Action;
  private readonly deleteCurrent: Action;
  private readonly noDeletes: boolean;
  private readonly noRewinds: boolean;
  private readonly trees: readonly LinkedWorktree[];

  constructor(
    private readonly repo: Repository,
    /** Prefix of the namespace being served. */
    private readonly base: BStr,
    private readonly say: Messages,
  ) {
    this.current = this.action("receive.denycurrentbranch");
    this.deleteCurrent = this.action("receive.denydeletecurrent");
    this.noDeletes = repo.config.bool("receive.denydeletes", false);
    this.noRewinds = repo.config.bool("receive.denynonfastforwards", false);
    this.trees = listWorktrees(repo).filter((w) => !w.bare);
  }

  private action(key: string): Action {
    const e = this.repo.config.entry(key);
    if (!e) return "default";
    const v = (e.value ?? "").toLowerCase();
    if (v === "ignore" || v === "warn" || v === "refuse") return v;
    if (v === "updateinstead") return "update";
    const on = parseBool(e.value);
    if (on === null) throw fatal(`bad boolean config value '${e.value}' for '${e.key}'`, "CONFIG_INVALID");
    return on ? "refuse" : "ignore";
  }

  /** Why a command is not allowed, or null; `after` then has to succeed before the ref changes. */
  check(c: PushCommand): { problem: BStr | null; after?: () => Promise<BStr | null> } {
    const { repo, say } = this;
    const no = (problem: BStr): { problem: BStr } => ({ problem });
    if (!c.ref.startsWith("refs/") || !isValidRefName(c.ref.slice(5), { onelevel: isDelete(c) })) {
      say.error(`refusing to update funny ref '${c.ref}' remotely`);
      return no("funny refname");
    }
    let after: (() => Promise<BStr | null>) | undefined;
    const tree = this.trees.find((w) => w.branch === c.ref);
    if (tree) {
      switch (this.current) {
        case "ignore":
          break;
        case "warn":
          say.warning("updating the current branch");
          break;
        case "update":
          after = () => this.updateTree(tree, c.new);
          break;
        default:
          say.error(`refusing to update checked out branch: ${c.ref}`);
          if (this.current === "default") say.error(CURRENT_HELP);
          return no("branch is currently checked out");
      }
    }
    if (!isDelete(c) && !repo.odb.has(c.new)) {
      say.error(`unpack should have generated ${c.new}, but I can't find it!`);
      return no("bad pack");
    }
    if (isDelete(c)) {
      if (this.noDeletes && c.ref.startsWith("refs/heads/")) {
        say.error(`denying ref deletion for ${c.ref}`);
        return no("deletion prohibited");
      }
      const name = this.base + c.ref;
      if (name === repo.refs.symref("HEAD") || this.trees.some((w) => w.branch === name)) {
        if (this.deleteCurrent === "warn") say.warning("deleting the current branch");
        else if (this.deleteCurrent !== "ignore") {
          if (this.deleteCurrent !== "refuse") say.error(DELETE_HELP);
          say.error(`refusing to delete the current branch: ${c.ref}`);
          return no("deletion of the current branch prohibited");
        }
      }
    } else if (this.noRewinds && !isNullOid(c.old) && c.ref.startsWith("refs/heads/")) {
      if (repo.odb.typeOf(c.old) !== "commit" || repo.odb.typeOf(c.new) !== "commit") {
        say.error(`Bad sha1 objects ${c.old} and ${c.new} for ${c.ref}`);
        return no("bad ref");
      }
      if (!isAncestor(repo, c.old, c.new)) {
        say.error(`denying non-fast-forward ${c.ref} (you should pull first)`);
        return no("non-fast-forward");
      }
    }
    return after ? { problem: null, after } : { problem: null };
  }

  /** Bring a clean work tree and its index to a new commit. */
  private async updateTree(tree: LinkedWorktree, oid: Oid): Promise<BStr | null> {
    const { repo } = this;
    const { ctx } = repo;
    const configured = tree.id === null ? repo.config.path("core.worktree", ctx) : null;
    const path = configured === null ? tree.path : resolve(repo.gitDir, configured);
    const place = { GIT_DIR: tree.gitDir, GIT_WORK_TREE: path };
    const env = { ...place, GIT_INDEX_FILE: undefined };
    const hooked = runHook(repo, "push-to-checkout", [oid], { env: place });
    if (hooked !== null) return hooked === 0 ? null : "push-to-checkout hook declined";
    const git = async (args: readonly BStr[]): Promise<boolean> => (await innerGit(ctx, args, { cwd: path, env })).status === 0;
    if (!(await git(["update-index", "-q", "--ignore-submodules", "--refresh"]))) return "Up-to-date check failed";
    if (!(await git(["diff-files", "--quiet", "--ignore-submodules", "--"]))) return "Working directory has unstaged changes";
    const head = tree.head === null || isNullOid(tree.head) ? repo.algo.emptyTree : "HEAD";
    if (!(await git(["diff-index", "--quiet", "--cached", "--ignore-submodules", head, "--"]))) return "Working directory has staged changes";
    if (!(await git(["read-tree", "-u", "-m", oid]))) return "Could not update working tree to new HEAD";
    return null;
  }
}
