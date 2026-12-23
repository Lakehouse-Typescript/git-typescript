import { runGit } from "../cli/nested.js";
import { advanceHead, commitHook, createCommit, firstLine, type NewCommit } from "../commit/create.js";
import { cleanupMessage, commentPrefix, type Cleanup } from "../commit/message.js";
import { deferMaintenance } from "../commit/maintenance.js";
import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { bin, type BStr } from "../util/bytes.js";
import { readText, writeText } from "../util/fsutil.js";
import { MemoryOutput } from "../util/io.js";

/** Recording applied commits. */

export interface DirectCommit extends NewCommit {
  /** Where HEAD is now; null on an unborn branch. */
  old: Oid | null;
  cleanup: Cleanup;
  /** What the reflog calls it. */
  action: BStr;
  /** The commit that is copied, for hooks that want to know. */
  picked?: Oid | null;
  hooks?: boolean;
}

/** Make a commit nobody wants to edit and move HEAD to it. Null when a hook refused. */
export function commitDirectly(repo: Repository, c: DirectCommit): Oid | null {
  const { ctx } = repo;
  let { message } = c;
  const mark = c.picked && (repo.hasHook("prepare-commit-msg") || repo.hasHook("post-commit"));
  if (mark) repo.refs.update("CHERRY_PICK_HEAD", c.picked!, undefined, { noDeref: true, skipLog: true });
  if (c.hooks !== false && repo.hasHook("prepare-commit-msg")) {
    const file = repo.gitPath("COMMIT_EDITMSG");
    writeText(ctx.fs, file, message);
    if (!commitHook(repo, "prepare-commit-msg", [repo.shownGitPath("COMMIT_EDITMSG"), "message"], { noEditor: true })) {
      ctx.error("'prepare-commit-msg' hook failed");
      return null;
    }
    message = readText(ctx.fs, file) ?? "";
  }
  message = cleanupMessage(message, c.cleanup, commentPrefix(repo));
  const oid = createCommit(repo, { ...c, message });
  advanceHead(repo, oid, c.old, `${c.action}: ${firstLine(message)}`);
  if (c.hooks !== false) commitHook(repo, "post-commit", [], { noEditor: true });
  if (mark && repo.refs.readRaw("CHERRY_PICK_HEAD")) repo.refs.delete("CHERRY_PICK_HEAD", undefined, { noDeref: true, skipLog: true });
  return oid;
}

export interface NestedCommit {
  edit: boolean;
  /** Run pre-commit and commit-msg hooks. */
  verify?: boolean;
  amend?: boolean;
  allowEmpty?: boolean;
  allowEmptyMessage?: boolean;
  cleanup?: BStr | null;
  sign?: BStr | false | null;
  /** File to take the message from instead of MERGE_MSG. */
  file?: BStr;
  env?: Record<string, BStr>;
  quiet?: boolean;
  /** Show what it says only when it fails, and as an error then. */
  hushed?: boolean;
}

/** Let `git commit` do it: with an editor, or to complain about empty commits. */
export async function commitNested(repo: Repository, o: NestedCommit): Promise<number> {
  const args: BStr[] = ["commit"];
  if (!o.verify) args.push("-n");
  if (o.quiet) args.push("-q");
  if (o.amend) args.push("--amend");
  if (o.sign === false) args.push("--no-gpg-sign");
  else if (o.sign !== null && o.sign !== undefined) args.push(`-S${o.sign}`);
  if (o.file !== undefined) args.push("-F", o.file);
  if (o.cleanup) args.push(`--cleanup=${o.cleanup}`);
  if (o.edit) args.push("-e");
  if (o.allowEmpty) args.push("--allow-empty");
  if (o.allowEmptyMessage) args.push("--allow-empty-message");
  const { ctx } = repo;
  const env = { ...deferMaintenance(ctx.env), ...(o.edit ? {} : { GIT_EDITOR: ":" }), ...o.env };
  const said = new MemoryOutput();
  const { status } = await runGit(ctx, args, { cwd: repo.workTree ?? ctx.cwd, stdin: "inherit", ...(o.hushed ? { stdout: said, stderr: said } : { stdout: "inherit" }), env });
  if (o.hushed && status !== 0) ctx.err(bin(said.bytes()));
  return status;
}
