import { PathspecFile } from "../worktree/arguments.js";
import { namedFile, type NamedFile } from "../cli/filename.js";
import { formatIdent, committerIsGuess, type Ident } from "../ident.js";
import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { reduceHeads } from "../revision/graph.js";
import { statusSummary } from "../submodule/summary.js";
import type { BStr } from "../util/bytes.js";
import { DATE_NORMAL, formatDate, formatTz } from "../util/date.js";
import { ExitError, fatal, GitError, strerror } from "../util/errors.js";
import { readText, writeText } from "../util/fsutil.js";
import { MemoryOutput } from "../util/io.js";
import { PatchOptions } from "../worktree/patch-select.js";
import { LongStatus } from "../worktree/status-long.js";
import type { StatusLook } from "../worktree/status-look.js";
import { statusPatches } from "../worktree/status-patch.js";
import type { StatusSettings } from "../worktree/status-settings.js";
import { printShort } from "../worktree/status-short.js";
import { collectStatus, type commitReason, type StatusResult } from "../worktree/status.js";
import { chooseAuthor } from "./author.js";
import { mergeAutostash } from "../merge/autostash.js";
import { runRerere } from "../merge/rerere.js";
import { advanceHead, awaitCommitHook, clearOperationState, commitHook, createCommit, firstLine, keptHeaders, mergeTagHeaders, postRewrite, reflogAction } from "./create.js";
import { draftHelp, draftMessage, onlySignoffs, readTemplate, type Draft, type FixupKind } from "./draft.js";
import { EditorError, launchEditor } from "./editor.js";
import { autoMaintenance } from "./maintenance.js";
import { cleanupMessage, commentPrefix, cutAtScissors, scissorsNotice, type Cleanup } from "./message.js";
import type { Staging } from "./staging.js";
import { printCommitSummary } from "./summary.js";
import { editTrailers } from "./trailers.js";

const EMPTY_AMEND = `You asked to amend the most recent commit, but doing so would make
it empty. You can repeat your command with --allow-empty, or you can
remove the commit entirely with "git reset HEAD^".
`;
const EMPTY_PICK = `The previous cherry-pick is now empty, possibly due to conflict resolution.
If you wish to commit it anyway, use:

    git commit --allow-empty

`;

/** What the options and configuration ask for. */
export class CommitRequest {
  quiet = false;
  message: BStr | null = null;
  file: NamedFile | null = null;
  author: BStr | null = null;
  date: BStr | null = null;
  reedit: BStr | null = null;
  reuse: BStr | null = null;
  fixup: BStr | null = null;
  squash: BStr | null = null;
  resetAuthor = false;
  trailers: BStr[] = [];
  signOff = false;
  template: BStr | null = null;
  edit: boolean | null = null;
  cleanup: BStr | null = null;
  includeStatus = true;
  sign: BStr | false | undefined = undefined;
  all = false;
  include = false;
  interactive = false;
  patch = false;
  readonly hunks = new PatchOptions();
  only = false;
  verify = true;
  dryRun = false;
  amend = false;
  postRewrite = true;
  pathspecFile = new PathspecFile();
  allowEmpty = false;
  allowEmptyMessage = false;
  fixupKind: FixupKind = "fixup";
}

export interface CommitPlan {
  head: Oid | null;
  whence: ReturnType<typeof commitReason>;
  reused: { oid: Oid; shown: BStr } | null;
  fixup: { kind: FixupKind; oid: Oid } | null;
  squash: Oid | null;
  sameSquash: boolean;
  cleanup: Cleanup;
  editor: boolean;
  /** An "amend!" commit, whose body becomes the new message. */
  rewords: boolean;
}

/** Turns a prepared index into a commit. */
export class Committer {
  constructor(
    private readonly repo: Repository,
    private readonly r: CommitRequest,
    private readonly s: StatusSettings,
    private readonly plan: CommitPlan,
  ) {}

  /** The commit that the new one is compared with. */
  private get base(): Oid | null {
    const { head } = this.plan;
    return this.r.amend && head !== null ? (this.repo.node(head).parents[0] ?? null) : head;
  }

  // ---- status

  private collect(staging: Staging): StatusResult {
    return collectStatus(this.repo, staging.ix, staging.wt, { ...this.s.collectOptions(null), against: this.base, allStaged: this.r.all });
  }
  private long(staging: Staging, look: StatusLook, patches: () => void): LongStatus {
    return new LongStatus(this.repo, look, {
      submoduleSummary: (staged) => statusSummary(this.repo, look, staged),
      patches,
    });
  }
  /** Status for the user. Returns whether there is something to commit. */
  private printStatus(staging: Staging, o: Partial<StatusLook> = {}): boolean {
    const { repo, s, r } = this;
    const { ctx } = repo;
    const result = this.collect(staging);
    const look = s.look(result, ctx.stdout, {
      colors: s.colors(ctx.stdout),
      committing: true,
      advise: false,
      amend: r.amend,
      initial: this.base === null,
      prefix: s.commentPrefix ? commentPrefix(repo) : null,
      showStash: repo.config.bool("status.showstash", false),
      untrackedMs: result.untrackedMs,
      ...o,
    });
    const out = this.long(staging, look, () => statusPatches(repo, look, staging.ix, staging.wt));
    out.print();
    return out.committable;
  }

  dryRun(staging: Staging, format: "short" | "porcelain" | "long"): number {
    const { repo, s, r } = this;
    if (format === "long") return this.printStatus(staging) ? 0 : 1;
    const result = this.collect(staging);
    const machine = format === "porcelain";
    const look = s.look(result, repo.ctx.stdout, {
      ...(machine || s.nul ? { aheadBehind: s.aheadBehind ?? true } : {}),
      ...(machine ? {} : { colors: s.colors(repo.ctx.stdout) }),
      showBranch: s.branch ?? (repo.config.bool("status.branch", false) && !machine && !s.nul),
      relative: s.relative && !machine,
      amend: r.amend,
      initial: this.base === null,
    });
    printShort(repo, look, { nul: s.nul, porcelain: machine });
    return new LongStatus(repo, look, { submoduleSummary: () => "", patches() {} }).committable ? 0 : 1;
  }

  // ---- committing

  async run(staging: Staging): Promise<number> {
    const { repo, r, plan } = this;
    const { ctx } = repo;
    const keepsAuthor = plan.reused !== null && !r.resetAuthor;
    const picked = plan.whence === "cherry-pick" || plan.whence === "rebase";
    const from = keepsAuthor ? plan.reused : picked && !r.resetAuthor && plan.reused === null ? this.pickedCommit() : null;
    const author = chooseAuthor(repo, { from, author: r.author, date: r.date });
    ctx.env["GIT_AUTHOR_NAME"] = author.name;
    ctx.env["GIT_AUTHOR_EMAIL"] = author.email;
    ctx.env["GIT_AUTHOR_DATE"] = `@${author.date.time} ${formatTz(author.date.tz)}`;
    const hook = (name: string, args: BStr[] = []): Promise<boolean> => awaitCommitHook(repo, name, args, { indexFile: staging.file, noEditor: !plan.editor });
    // What the hook does to the index counts for the commit, but not for deciding whether to make one.
    const hooked = r.verify && repo.hasHook("pre-commit");
    if (hooked && !(await hook("pre-commit"))) return 1;

    const template = this.template();
    const draft = draftMessage(repo, {
      message: r.message, file: r.file, reuse: plan.reused, fixup: plan.fixup, squash: plan.squash, sameSquash: plan.sameSquash,
      template, whence: plan.whence, cleanup: plan.cleanup, signOff: r.signOff,
    });
    repo.ident("committer");
    const showsDate = from !== null || r.date !== null;
    if (!this.write(staging, draft, author, showsDate)) return 1;
    if (hooked) staging.reread();
    const path = repo.gitPath("COMMIT_EDITMSG");
    const shown = repo.shownGitPath("COMMIT_EDITMSG");
    if (!(await hook("prepare-commit-msg", [shown, ...draft.origin]))) return 1;
    if (plan.editor) {
      try {
        await launchEditor(repo, path, { env: { GIT_INDEX_FILE: staging.file } });
      } catch (e) {
        if (!(e instanceof EditorError)) throw e;
        ctx.error(e.message);
        ctx.err("Please supply the message using either -m or -F option.\n");
        return 1;
      }
    }
    if (r.verify && !(await hook("commit-msg", [shown]))) return 1;

    let message = readText(ctx.fs, path);
    if (message === null) throw fatal("could not read commit message: No such file or directory");
    if (this.s.verbose || plan.cleanup === "scissors") message = cutAtScissors(message, draft.comment);
    message = cleanupMessage(message, plan.cleanup, draft.comment);
    if (!r.allowEmptyMessage) {
      if (this.isEmpty(message)) {
        ctx.because("ABORTED");
        ctx.err("Aborting commit due to empty commit message.\n");
        return 1;
      }
      if (template && this.untouched(message, template, draft.comment)) {
        ctx.err("Aborting commit; you did not edit the message.\n");
        return 1;
      }
      if (plan.rewords && message.startsWith("amend! ") && this.isEmpty(message.replace(/^(?:[^\n]*\S[^\n]*(?:\n|$))+/, ""))) {
        ctx.because("ABORTED");
        ctx.err("Aborting commit due to empty commit message body.\n");
        return 1;
      }
    }

    const old = plan.head;
    const parents = this.parents();
    const oid = createCommit(repo, {
      tree: this.tree(staging),
      parents: parents.oids,
      message,
      author: formatIdent(author),
      extra: r.amend && old !== null ? keptHeaders(repo.commit(old)) : mergeTagHeaders(repo, parents.merged),
      sign: r.sign,
    });
    const kind = r.amend ? " (amend)" : old === null ? " (initial)" : plan.whence === "merge" ? " (merge)" : picked ? " (cherry-pick)" : "";
    advanceHead(repo, oid, old, `${reflogAction(repo, `commit${kind}`)}: ${firstLine(message)}`);
    clearOperationState(repo);
    staging.commit();
    await this.afterwards(staging, oid, old);
    if (!r.quiet) printCommitSummary(repo, oid, { showDate: showsDate, amended: r.amend });
    await mergeAutostash.finish(repo, { tidy: false });
    return 0;
  }

  private pickedCommit(): { oid: Oid; shown: BStr } | null {
    const oid = this.repo.refs.note("CHERRY_PICK_HEAD");
    return oid === null ? null : { oid, shown: "CHERRY_PICK_HEAD" };
  }

  /** The template, unless the message comes from somewhere else. */
  private template(): NamedFile | null {
    const { repo, r } = this;
    if (r.message !== null || r.file !== null || r.reuse !== null || r.reedit !== null) return null;
    if (r.template !== null) return r.template === "" ? null : namedFile(repo.ctx, repo, r.template);
    const v = repo.config.path("commit.template", repo.ctx);
    return v === null ? null : { path: v[0] === "/" || v === "" ? v : `${repo.requireWorkTree()}/${v}`, shown: v };
  }

  /** Put the draft where editor and hooks find it. False when there is nothing to commit. */
  private write(staging: Staging, draft: Draft, author: Ident, showsDate: boolean): boolean {
    const { repo, r, s, plan } = this;
    const { ctx } = repo;
    let text = draft.text;
    let committable: boolean;
    if (plan.editor && r.includeStatus) {
      const result = this.collect(staging);
      const out = new MemoryOutput();
      const look = s.look(result, out, {
        committing: true, advise: false, amend: r.amend, initial: this.base === null, hints: false, prefix: draft.comment, untrackedMs: result.untrackedMs,
      });
      const help = draftHelp(draft, { whence: plan.whence, cleanup: plan.cleanup, emptyOk: r.allowEmptyMessage, people: this.people(author, showsDate) });
      const status = this.long(staging, look, () => {
        if (plan.cleanup !== "scissors") out.write(scissorsNotice(draft.comment));
        statusPatches(repo, look, staging.ix, staging.wt, { color: "never" });
      });
      look.quiet = true;
      status.print();
      text += help + out.text();
      committable = status.committable;
    } else committable = this.differs(staging);
    try {
      writeText(ctx.fs, repo.gitPath("COMMIT_EDITMSG"), text);
    } catch (e) {
      throw fatal(`could not open '${repo.shownGitPath("COMMIT_EDITMSG")}': ${strerror(e)}`);
    }
    repo.adjustShared(repo.gitPath("COMMIT_EDITMSG"), false);
    const mayBeEmpty = r.allowEmpty || plan.whence === "merge" || (r.amend && plan.head !== null && repo.node(plan.head).parents.length > 1);
    if (!committable && !mayBeEmpty) {
      ctx.because("NOTHING_TO_COMMIT");
      if (r.amend) ctx.err(EMPTY_AMEND);
      else if (plan.whence !== "commit") ctx.err(`${EMPTY_PICK}Otherwise, please use 'git ${plan.whence === "rebase" ? "rebase" : "cherry-pick"} --skip'\n`);
      this.printStatus(staging, { verbose: 0, ...(s.commentPrefix ? { prefix: draft.comment } : {}) });
      return false;
    }
    if (r.trailers.length) this.addTrailers(draft.comment);
    return true;
  }

  private addTrailers(comment: BStr): void {
    const { repo, r } = this;
    const path = repo.gitPath("COMMIT_EDITMSG");
    const text = readText(repo.ctx.fs, path) ?? "";
    for (const t of r.trailers) {
      if (t === "") {
        repo.ctx.error("empty --trailer argument");
        throw fatal("unable to pass trailers to --trailers");
      }
      if (/^[=:]/.test(t)) {
        repo.ctx.error(`invalid trailer '${t}': missing key before separator`);
        throw fatal("unable to pass trailers to --trailers");
      }
    }
    writeText(repo.ctx.fs, path, editTrailers(repo, repo.ctx, text, { add: r.trailers.map((t) => ({ text: t })), divider: false, comment, open: true }));
  }

  /** People worth mentioning in the template. */
  private people(author: Ident, showsDate: boolean): BStr[] {
    const { repo } = this;
    const committer = repo.ident("committer");
    const out: BStr[] = [];
    const who = (i: Ident): BStr => `${i.name} <${i.email}>`;
    if (who(author) !== who(committer)) out.push(`Author:    ${who(author)}`);
    if (showsDate) out.push(`Date:      ${formatDate(author.date, DATE_NORMAL, repo.ctx.clock)}`);
    if (committerIsGuess(repo.ctx, repo.config)) out.push(`Committer: ${who(committer)}`);
    return out;
  }

  /** Whether the index differs from the commit it is compared with. */
  private differs(staging: Staging): boolean {
    const { repo } = this;
    if (staging.ix.unmerged()) return true;
    const base = this.base;
    const tree = base === null ? repo.algo.emptyTree : repo.node(base).tree;
    try {
      return staging.ix.writeTree({ missingOk: true, dryRun: true }) !== tree;
    } catch (e) {
      if (!(e instanceof GitError) || e.code !== "OBJECT_NOT_FOUND") throw e;
      repo.ctx.error(e.message);
      return true;
    }
  }

  private tree(staging: Staging): Oid {
    try {
      return staging.ix.writeTree();
    } catch (e) {
      if (!(e instanceof GitError) || e.code === "FATAL") throw e;
      this.repo.ctx.error(e.message);
      this.repo.ctx.error("Error building trees");
      throw new ExitError(1);
    }
  }

  /** Nothing but sign-offs was added to the template. */
  private untouched(message: BStr, template: NamedFile, comment: BStr): boolean {
    const { cleanup } = this.plan;
    if (cleanup === "verbatim") return false;
    // Amending goes without a template, there or not.
    if (this.plan.reused && !this.repo.ctx.fs.stat(template.path)) return false;
    const before = cleanupMessage(readTemplate(this.repo, template), cleanup === "scissors" ? "whitespace" : cleanup, comment);
    return message.startsWith(before) && onlySignoffs(message, before.length);
  }
  private isEmpty(message: BStr): boolean {
    if (this.plan.cleanup === "verbatim" && message !== "") return false;
    return onlySignoffs(message);
  }

  /** Parents of the new commit, and the objects MERGE_HEAD names. */
  private parents(): { oids: Oid[]; merged: Oid[] } {
    const { repo, r, plan } = this;
    if (plan.head === null) return { oids: [], merged: [] };
    if (r.amend) return { oids: [...repo.node(plan.head).parents], merged: [] };
    if (plan.whence !== "merge") return { oids: [plan.head], merged: [] };
    const merged = (readText(repo.ctx.fs, repo.gitPath("MERGE_HEAD")) ?? "").split("\n").filter((l) => l !== "");
    const oids = [plan.head, ...merged.map((l) => {
      const oid = repo.peelTo(l, "commit");
      if (oid === null) throw fatal(`Corrupt MERGE_HEAD file (${l})`);
      return oid;
    })];
    const forced = (readText(repo.ctx.fs, repo.gitPath("MERGE_MODE")) ?? "").includes("no-ff");
    return { oids: forced ? oids : reduceHeads(repo, oids), merged };
  }

  /** Everything that follows once the branch points at the new commit. */
  private async afterwards(staging: Staging, oid: Oid, old: Oid | null): Promise<void> {
    const { repo, r, plan } = this;
    runRerere(repo, null, staging.ix);
    await autoMaintenance(repo, r.quiet);
    commitHook(repo, "post-commit", [], { noEditor: !plan.editor });
    if (r.amend && r.postRewrite && old !== null) postRewrite(repo, "amend", [[old, oid]]);
  }
}
