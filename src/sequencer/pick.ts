import { authorOf } from "../commit/draft.js";
import { cleanupMode, commentPrefix, type Cleanup } from "../commit/message.js";
import { printCommitSummary } from "../commit/summary.js";
import { conflictNote, writeMergeMessage } from "../merge/state.js";
import { runRerere } from "../merge/rerere.js";
import { stagedPaths } from "../merge/apply.js";
import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { advise, adviceOn } from "../util/advice.js";
import type { BStr } from "../util/bytes.js";
import { fatal, type GitError, type GitErrorCode } from "../util/errors.js";
import { removeFile } from "../util/fsutil.js";
import { RESOLVE_FIRST } from "../commit/unfinished.js";
import { commitDirectly, commitNested } from "./commit.js";
import { labelOf, namedCommit, revertMessage, withTrailers, type NamedCommit } from "./message.js";
import type { PickOptions } from "./options.js";
import { usesTrees, type Change, type Site } from "./site.js";

/** Applying one commit, or undoing it, on top of the current one. */

export type PickKind = "pick" | "revert";
export const verbOf = (kind: PickKind): "cherry-pick" | "revert" => (kind === "pick" ? "cherry-pick" : "revert");

/** The command cannot go on; why was printed before. */
export const failed = (verb: BStr): GitError => fatal(`${verb} failed`);

const PENDING = { pick: "CHERRY_PICK_HEAD", revert: "REVERT_HEAD" } as const;

export function clearPicked(repo: Repository): void {
  for (const r of Object.values(PENDING)) if (repo.refs.note(r) !== null) repo.refs.setNote(r, null);
  removeFile(repo.ctx.fs, repo.gitPath("MERGE_MSG"));
}

/** Refuse to go on over changes in the index. */
export function refuseDirty(repo: Repository, verb: BStr): void {
  repo.ctx.error(`your local changes would be overwritten by ${verb}.`, "WOULD_OVERWRITE");
  if (adviceOn(repo.ctx, repo.config, "commitBeforeMerge")) repo.ctx.hint("commit your changes or stash them to proceed.");
}

export function refuseConflicts(repo: Repository, kind: PickKind, code: GitErrorCode): void {
  repo.ctx.error(`${kind === "revert" ? "Reverting" : "Cherry-picking"} is not possible because you have unmerged files.`, code);
  if (adviceOn(repo.ctx, repo.config, "resolveConflict")) repo.ctx.hint(RESOLVE_FIRST);
}

/** How a message is tidied when nobody edits it. */
function tidying(o: PickOptions): Cleanup {
  if (o.cleanup === "default") return "strip";
  if (o.cleanup !== null) return cleanupMode(o.cleanup, false);
  return o.signOff || o.recordOrigin ? "whitespace" : "verbatim";
}

export class Picker {
  constructor(
    private readonly site: Site,
    private readonly o: PickOptions,
    /** What the reflog says. */
    private readonly action: BStr,
  ) {}

  /** Null when it went well, the exit status when the user has to step in. Throws when nothing could be done. */
  async pick(kind: PickKind, oid: Oid): Promise<number | null> {
    const { site, o } = this;
    const { repo } = site;
    const { ctx } = repo;
    const verb = verbOf(kind);
    const c = namedCommit(repo, oid);
    const head = repo.head();
    const headTree = this.start(head, verb);
    const { parents, tree } = repo.node(oid);
    const parent = this.parentOf(c, parents, verb);
    if (o.fastForward && kind === "pick" && parent === head) {
      if (!site.move(headTree, tree, "merge")) throw failed(verb);
      repo.refs.update("HEAD", oid, head, { message: `${this.action}: fast-forward` });
      return null;
    }
    const base = parent === null ? repo.algo.emptyTree : repo.node(parent).tree;
    const message = kind === "pick" ? c.message : revertMessage(repo, c, parents.length > 1 ? parent : null, o.reference);
    const text = withTrailers(repo, message, { origin: kind === "pick" && o.recordOrigin ? oid : null, signOff: o.signOff });
    const style = kind === "revert" ? { ...o, strategy: null } : o;
    const outcome = await site.apply(headTree, changeFor(kind, c, parent, base, tree), style);
    if (outcome === "failed") {
      writeMergeMessage(repo, text);
      this.complain(kind, c);
    }
    if (outcome === "refused" || outcome === "failed") throw failed(verb);
    if (outcome === "conflict") return this.stop(kind, c, text);
    const now = site.ix.writeTree();
    const unchanged = now === headTree;
    const wasEmpty = base === tree;
    const allowed = unchanged && (o.keepRedundant || (wasEmpty && o.allowEmpty));
    if (unchanged && !allowed && !wasEmpty && o.dropRedundant) {
      ctx.err(`dropping ${oid} ${c.subject} -- patch contents already upstream\n`);
      repo.refs.setNote("AUTO_MERGE", null);
      return null;
    }
    if (o.noCommit) {
      writeMergeMessage(repo, text);
      if (kind === "revert") this.remember(kind, oid);
      return null;
    }
    if (o.edit || (unchanged && !allowed)) {
      writeMergeMessage(repo, text);
      if (kind === "pick") this.remember(kind, oid);
      const status = await commitNested(repo, {
        edit: o.edit ?? false, allowEmpty: allowed, allowEmptyMessage: o.allowEmptyMessage, sign: o.sign,
        ...(o.edit ? {} : { file: repo.gitPath("MERGE_MSG"), cleanup: tidying(o) }),
        env: { GIT_REFLOG_ACTION: this.action },
      });
      site.forget();
      if (status !== 0) return status;
      clearPicked(repo);
      return null;
    }
    const made = await commitDirectly(repo, {
      tree: now, parents: head === null ? [] : [head], message: text, ...(kind === "pick" ? { author: authorOf(repo, oid) } : {}), old: head, cleanup: tidying(o), action: this.action, picked: kind === "pick" ? oid : null,
      ...(o.sign === null ? {} : { sign: o.sign }),
    });
    if (made === null) {
      writeMergeMessage(repo, text);
      if (kind === "pick") this.remember(kind, oid);
      return 1;
    }
    clearPicked(repo);
    printCommitSummary(repo, made, { showDate: true, amended: true, plain: true });
    repo.ctx.stdout.flush();
    return null;
  }

  /** The tree that changes are made to. */
  private start(head: Oid | null, verb: BStr): Oid {
    const { site, o } = this;
    const { repo } = site;
    if (site.ix.unmerged()) {
      if (o.noCommit) {
        for (const e of site.ix.rows) if (e.stage > 0) repo.ctx.err(`${e.path}: unmerged (${e.oid})\n`);
        repo.ctx.error("your index file is unmerged.");
      } else refuseConflicts(repo, verb === "revert" ? "revert" : "pick", "IN_PROGRESS");
      throw failed(verb);
    }
    if (o.noCommit) return site.ix.writeTree();
    const tree = head === null ? repo.algo.emptyTree : repo.node(head).tree;
    if (stagedPaths(repo, site.ix, tree).length) {
      refuseDirty(repo, verb);
      throw failed(verb);
    }
    return tree;
  }

  private parentOf(c: NamedCommit, parents: readonly Oid[], verb: BStr): Oid | null {
    const { repo } = this.site;
    const n = this.o.mainline;
    if (parents.length > 1 && n === 0) repo.ctx.error(`commit ${c.oid} is a merge but no -m option was given.`);
    else if (parents.length && n > parents.length) repo.ctx.error(`commit ${c.oid} does not have parent ${n}`);
    else return parents[Math.max(n - 1, 0)] ?? null;
    throw failed(verb);
  }

  /** Tell other commands what is going on. */
  private remember(kind: PickKind, oid: Oid): void {
    this.site.repo.refs.setNote(PENDING[kind], oid);
  }

  private complain(kind: PickKind, c: NamedCommit): void {
    this.site.repo.ctx.error(`could not ${kind === "pick" ? "apply" : "revert"} ${c.short}... ${c.subject}`);
  }

  /** Leave the conflicts to the user. */
  private stop(kind: PickKind, c: NamedCommit, text: BStr): number {
    const { site, o } = this;
    const { repo } = site;
    const note = kind === "revert" || usesTrees(o.strategy) ? conflictNote(site.ix, o.cleanup === "scissors", commentPrefix(repo)) : "";
    writeMergeMessage(repo, text + note);
    this.complain(kind, c);
    repo.ctx.because("MERGE_CONFLICT");
    // Scripts that pick commits have their own way to go on.
    const help = repo.ctx.env["GIT_CHERRY_PICK_HELP"];
    if (kind === "revert" || (help === undefined && !o.noCommit)) this.remember(kind, c.oid);
    advise(repo.ctx, repo.config, "mergeConflict", help ?? conflictHelp(verbOf(kind), o.noCommit));
    runRerere(repo, o.rerereAutoupdate);
    site.forget();
    return 1;
  }
}

function changeFor(kind: PickKind, c: NamedCommit, parent: Oid | null, base: Oid, tree: Oid): Change {
  const own = labelOf(c);
  const before = parent === null ? "(empty tree)" : `parent of ${own}`;
  return kind === "pick"
    ? { base, theirs: tree, labels: { base: before, ours: "HEAD", theirs: own }, commits: { base: parent ?? base, theirs: c.oid } }
    : { base: tree, theirs: base, labels: { base: own, ours: "HEAD", theirs: before }, commits: { base: c.oid, theirs: parent ?? base } };
}

function conflictHelp(verb: BStr, noCommit: boolean): BStr {
  return noCommit
    ? "after resolving the conflicts, mark the corrected paths\nwith 'git add <paths>' or 'git rm <paths>'"
    : `After resolving the conflicts, mark them with\n"git add/rm <pathspec>", then run\n"git ${verb} --continue".\nYou can instead skip this commit with "git ${verb} --skip".\nTo abort and get back to the state before "git ${verb}",\nrun "git ${verb} --abort".`;
}
