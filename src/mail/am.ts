import { autoMaintenance } from "../commit/maintenance.js";
import { choosePager } from "../cli/pager.js";
import { messageOf } from "../commit/draft.js";
import { advanceHead, clearOperationState, commitHook, createCommit, firstLine, postRewrite, reflogAction } from "../commit/create.js";
import { launchEditor, EditorError } from "../commit/editor.js";
import { stripSpace } from "../commit/message.js";
import { signOff } from "../commit/signoff.js";
import { TrailerConfig } from "../commit/trailers.js";
import { diffTrees } from "../diff/compare.js";
import { diffcore } from "../diff/diffcore.js";
import { DiffOptions } from "../diff/options.js";
import { showDiff } from "../diff/output.js";
import { splitIdent } from "../ident.js";
import { stagedPaths } from "../merge/apply.js";
import { clearRerere, runRerere } from "../merge/rerere.js";
import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { adviceOn, advise } from "../util/advice.js";
import { bin, type BStr } from "../util/bytes.js";
import { DATE_NORMAL, formatDate } from "../util/date.js";
import { ExitError, fatal, strerror } from "../util/errors.js";
import { MemoryOutput } from "../util/io.js";
import { resetFiles } from "../worktree/reset.js";
import { WorkTree } from "../worktree/worktree.js";
import { applyPatch } from "./am-apply.js";
import { detectFormat, splitPatches, type PatchFormat } from "./formats.js";
import { mailInfoText, readMail } from "./mailinfo.js";
import { AmSession, type AmSettings, type PatchAuthor } from "./session.js";
import { mailSettings } from "./settings.js";

/** Making commits from mailed patches. */

export interface AmOptions extends AmSettings {
  interactive: boolean;
  hooks: boolean;
  /** Commit mails without a patch too. */
  allowEmpty: boolean;
  empty: "stop" | "drop" | "keep";
  /** Stage what earlier resolutions settle; null leaves it to the configuration. */
  rerere: boolean | null;
  sign?: BStr | false;
  committerDateIsAuthorDate: boolean;
  ignoreDate: boolean;
  /** What to tell when a patch does not apply; null for the usual hints. */
  resolveMessage: BStr | null;
}

export interface AmInput {
  /** From the top of the work tree. */
  paths: readonly BStr[];
  /** Null to find out. */
  format: PatchFormat | null;
  keepCr: boolean;
  /** Take messages and changes from the commits that the mails name. */
  rebasing: boolean;
}

export class Am {
  constructor(
    readonly repo: Repository,
    readonly session: AmSession,
    readonly o: AmOptions,
  ) {}

  say(text: BStr): void {
    if (!this.o.quiet) this.repo.ctx.out(`${text}\n`);
  }

  // ---- starting

  async start(input: AmInput): Promise<number> {
    const { repo, session, o } = this;
    const { ctx } = repo;
    const top = ctx.derive({ cwd: repo.workTree ?? ctx.cwd });
    const format = input.format ?? detectFormat(top, input.paths[0]);
    if (format === null) {
      ctx.err("Patch format detection failed.\n");
      return 128;
    }
    session.create();
    const count = splitPatches(top, session.dir, { ...input, format });
    if (count === null) {
      session.destroy();
      throw fatal("Failed to split patches.");
    }
    session.save(o);
    session.write(input.rebasing ? "rebasing" : "applying", "");
    const head = repo.head();
    if (!input.rebasing) {
      if (head !== null) repo.refs.update("ORIG_HEAD", head, undefined, { noDeref: true, message: "am", skipLog: true });
      else if (repo.refs.readRaw("ORIG_HEAD")) repo.refs.delete("ORIG_HEAD", undefined, { noDeref: true, skipLog: true });
    }
    this.noteHead(head);
    session.next = 1;
    session.write("last", `${count}\n`);
    return this.run(false);
  }

  private noteHead(head: Oid | null): void {
    this.session.write("abort-safety", head === null ? "" : `${head}\n`);
  }

  // ---- the patches one after the other

  /** With `retry`, the message of the current patch is there already. */
  async run(retry: boolean): Promise<number> {
    const { session } = this;
    session.remove("dirtyindex");
    this.refuseStaged();
    while (session.next <= session.last) {
      const mail = session.read(session.mail);
      if (mail !== null) await this.one(mail, retry);
      this.advance();
      if (retry) this.restore();
      retry = false;
    }
    return this.finish();
  }

  /** What a call changes about the settings is for the patch it is about. */
  private restore(): void {
    Object.assign(this.o, this.session.load());
  }

  private async one(mail: BStr, retry: boolean): Promise<void> {
    const { repo, session, o } = this;
    if (!retry && !(session.rebasing ? this.readCommit(mail) : this.readMail(mail))) return;
    if (retry) session.check();
    if (!(await this.agreed())) return;
    const empty = !session.read("patch");
    if (empty && !this.emptyWanted()) return;
    if (o.hooks && !commitHook(repo, "applypatch-msg", [session.shown("final-commit")])) throw new ExitError(1);
    const { message } = session;
    if (empty) this.say(`Creating an empty commit: ${firstLine(message)}`);
    else {
      this.say(`Applying: ${firstLine(message)}`);
      const outcome = applyPatch(this);
      if (outcome === "failed") {
        repo.ctx.out(`Patch failed at ${session.mail} ${firstLine(message)}\n`);
        if (adviceOn(repo.ctx, repo.config, "amWorkDir")) repo.ctx.hint("Use 'git am --show-current-patch=diff' to see the failed patch");
        throw this.stuck();
      }
      if (outcome === "applied before") return this.say("No changes -- Patch already applied.");
    }
    this.commit();
  }

  private refuseStaged(): void {
    const { repo, session } = this;
    const { ctx } = repo;
    const ix = repo.readIndex();
    const { unmerged } = new WorkTree(repo, () => ix).refresh(ix);
    ctx.out(unmerged.map((p) => `${p}: needs merge\n`).join(""));
    if (ix.entries.length) ix.tryWrite();
    const head = repo.head();
    const staged = stagedPaths(repo, ix, head === null ? null : repo.node(head).tree);
    if (!staged.length) return;
    session.write("dirtyindex", "t\n");
    throw fatal(`Dirty index: cannot apply patches (dirty: ${[...new Set(staged)].join(" ")})`);
  }

  private async finish(): Promise<number> {
    const { repo, session, o } = this;
    const rewritten = session.read("rewritten");
    if (rewritten) {
      const pairs = rewritten.trimEnd().split("\n").map((l) => l.split(" ") as [Oid, Oid]);
      postRewrite(repo, "rebase", pairs);
    }
    if (session.rebasing) return 0;
    session.destroy();
    await autoMaintenance(repo, o.quiet);
    return 0;
  }

  /** Go on to the next mail. */
  private advance(): void {
    const { repo, session } = this;
    session.remove("author-script", "final-commit", "original-commit");
    if (session.rebasing && repo.refs.readRaw("REBASE_HEAD")) repo.refs.delete("REBASE_HEAD", undefined, { noDeref: true, skipLog: true });
    this.noteHead(repo.head());
    session.next += 1;
  }

  /** Stop and let the user sort things out. */
  private stuck(): ExitError {
    const { ctx, config } = this.repo;
    if (this.o.resolveMessage !== null) advise(ctx, config, "mergeConflict", this.o.resolveMessage);
    else {
      const am = this.o.interactive ? "git am -i" : "git am";
      const lines = [`When you have resolved this problem, run "${am} --continue".`, `If you prefer to skip this patch, run "${am} --skip" instead.`];
      if (!this.session.read("patch")) lines.push(`To record the empty patch as an empty commit, run "${am} --allow-empty".`);
      lines.push(`To restore the original branch and stop patching, run "${am} --abort".`);
      advise(ctx, config, "mergeConflict", lines.join("\n"));
    }
    return new ExitError(128);
  }

  /** Whether a mail without a patch becomes a commit. */
  private emptyWanted(): boolean {
    const { o, session } = this;
    if (o.empty === "keep") return true;
    if (o.empty === "drop") {
      this.say(`Skipping: ${firstLine(session.message)}`);
      return false;
    }
    this.repo.ctx.out("Patch is empty.\n");
    throw this.stuck();
  }

  // ---- reading patches

  /** False for mails that are no patches. */
  private readMail(text: BStr): boolean {
    const { repo, session, o } = this;
    const { ctx } = repo;
    const rules = mailSettings(ctx, repo.config);
    rules.keepSubject = o.keep === "all";
    rules.keepBrackets = o.keep === "other";
    rules.messageId = o.messageId;
    if (!o.utf8) rules.charset = null;
    rules.scissors = o.scissors ?? rules.scissors;
    rules.quotedCr = o.quotedCr ?? rules.quotedCr;
    session.write("msg", "");
    session.write("patch", "");
    const mail = readMail(ctx, text, rules, session.shown("patch"));
    session.write("msg", mail.message);
    session.write("patch", mail.patch);
    session.write("info", mail.empty ? "" : mailInfoText(mail));
    if (mail.flowed) ctx.warning("Patch sent with format=flowed; space at the end of lines might be lost.");
    if (mail.failed) throw fatal("could not parse patch");
    if (mail.author?.name === "Mail System Internal Data") return false;
    const { name = "", email = "" } = mail.author ?? {};
    let message = stripSpace(`${mail.subject ?? ""}\n\n${mail.message}`);
    if (o.signoff) message = signed(repo, message);
    session.describe({ name, email, date: mail.date ?? "" }, message, null);
    return true;
  }

  /** The commit that a mail was made from. */
  private readCommit(text: BStr): boolean {
    const { repo, session } = this;
    const oid = /^From ([0-9a-f]+) /.exec(text)?.[1] ?? "";
    if (oid.length !== repo.algo.hexsz || !repo.odb.has(oid)) throw fatal(`could not parse ${session.shown(session.mail)}`);
    const who = splitIdent(repo.commit(oid).author);
    const author: PatchAuthor = { name: who?.name ?? "", email: who?.email ?? "", date: who?.date ? formatDate(who.date, DATE_NORMAL, repo.ctx.clock) : "" };
    session.write("patch", changesOf(repo, oid));
    session.describe(author, messageOf(repo, oid), oid);
    return true;
  }

  // ---- asking

  /** Show the message and ask what to do with it, when the user wants that. */
  private async agreed(): Promise<boolean> {
    const { repo, session, o } = this;
    const { ctx } = repo;
    while (o.interactive) {
      ctx.out(`Commit Body is:\n--------------------------\n${session.message}--------------------------\n`);
      ctx.out("Apply? [y]es/[n]o/[e]dit/[v]iew patch/[a]ccept all: ");
      ctx.stdout.flush();
      const answer = ctx.stdin.readLine();
      if (answer === null) throw fatal("unable to read from stdin; aborting");
      switch (answer[0]?.toLowerCase()) {
        case "a":
          o.interactive = false;
          return true;
        case "y":
          return true;
        case "n":
          return false;
        case "e":
          await this.edit();
          break;
        case "v":
          await this.view();
          break;
      }
    }
    return true;
  }

  private async view(): Promise<void> {
    const { repo: { ctx, config }, session } = this;
    const pager = choosePager(ctx, config);
    if (pager === null) ctx.out(session.read("patch") ?? "");
    else await ctx.runForUser([pager, session.path("patch")], { shell: true });
  }

  private async edit(): Promise<void> {
    const { repo, session } = this;
    try {
      await launchEditor(repo, session.path("final-commit"));
    } catch (e) {
      if (!(e instanceof EditorError)) throw e;
      repo.ctx.error(e.message);
    }
  }

  // ---- recording

  private commit(): void {
    const { repo, session, o } = this;
    const { ctx } = repo;
    if (o.hooks && !commitHook(repo, "pre-applypatch")) throw new ExitError(1);
    const tree = repo.readIndex().writeTree();
    const { message } = session;
    const by = session.author;
    const parent = repo.head();
    if (parent === null && !o.quiet) ctx.err("applying to an empty history\n");
    const { original } = session;
    const author = original !== null ? repo.commit(original).author : repo.ident("author", { ...by, date: o.ignoreDate ? "" : by.date });
    const committer = repo.ident("committer", o.committerDateIsAuthorDate ? { date: o.ignoreDate ? "" : by.date } : {});
    const oid = createCommit(repo, { tree, parents: parent === null ? [] : [parent], message, author, committer, sign: o.sign });
    advanceHead(repo, oid, parent, `${reflogAction(repo, "am")}: ${firstLine(message)}`);
    if (session.rebasing && original !== null) this.noteRewritten(original, oid);
    commitHook(repo, "post-applypatch");
  }

  private noteRewritten(from: Oid, to: Oid): void {
    const { session } = this;
    session.write("rewritten", `${session.read("rewritten") ?? ""}${from} ${to}\n`);
  }

  // ---- going on after a stop

  /** Add the sign-off to the current message. */
  signOff(): void {
    const { session } = this;
    session.write("final-commit", signed(this.repo, session.message));
  }

  /** Commit what the user staged for the current patch, then do the rest. */
  async resolved(): Promise<number> {
    const { repo, session, o } = this;
    const { ctx } = repo;
    session.check();
    const { message } = session;
    this.say(`Applying: ${firstLine(message)}`);
    const ix = repo.readIndex();
    const head = repo.head();
    if (!stagedPaths(repo, ix, head === null ? null : repo.node(head).tree).length) {
      if (o.allowEmpty && !session.read("patch")) ctx.out("No changes - recorded it as an empty commit.\n");
      else {
        ctx.out("No changes - did you forget to use 'git add'?\nIf there is nothing left to stage, chances are that something else\nalready introduced the same changes; you might want to skip this patch.\n");
        throw this.stuck();
      }
    }
    if (ix.unmerged()) {
      ctx.out("You still have unmerged paths in your index.\nYou should 'git add' each file with resolved conflicts to mark them as such.\nYou might run `git rm` on a file to accept \"deleted by them\" for it.\n");
      throw this.stuck();
    }
    if (await this.agreed()) {
      runRerere(repo, o.rerere);
      this.commit();
    }
    this.advance();
    this.restore();
    return this.run(false);
  }

  /** Give up on the current patch and do the rest. */
  async skip(): Promise<number> {
    const { repo, session } = this;
    clearRerere(repo);
    const head = repo.head();
    this.cleanIndex(head);
    if (session.rebasing) {
      const { original } = session;
      if (original !== null && head !== null) this.noteRewritten(original, head);
    }
    this.advance();
    this.restore();
    return this.run(false);
  }

  /** Go back to where everything started. */
  abort(): number {
    const { repo, session } = this;
    if (!this.safeToAbort()) {
      session.destroy();
      return 0;
    }
    clearRerere(repo);
    const now = repo.head();
    const start = repo.refs.oid("ORIG_HEAD");
    this.cleanIndex(start);
    if (start !== null) repo.refs.update("HEAD", start, now, { message: "am --abort" });
    else if (now !== null) repo.refs.delete(repo.refs.symref("HEAD") ?? "HEAD", undefined, { noDeref: true });
    session.destroy();
    return 0;
  }

  private safeToAbort(): boolean {
    const { repo, session } = this;
    if (session.has("dirtyindex")) return false;
    if ((session.line("abort-safety") || null) === repo.head()) return true;
    repo.ctx.warning("You seem to have moved HEAD since the last 'am' failure.\nNot rewinding to ORIG_HEAD");
    return false;
  }

  /** Drop what is staged, and bring the files to `to` where nothing else was changed. */
  private cleanIndex(to: Oid | null): void {
    const { repo } = this;
    const lock = repo.lockIndex();
    try {
      const ix = repo.readIndex();
      if (!resetFiles(repo, ix, to, "merge")) throw fatal("failed to clean index");
      ix.writeTo(lock);
      lock.commit();
    } finally {
      lock.rollback();
    }
    clearOperationState(repo);
  }

  /** The current mail, or only the patch in it. */
  current(what: "raw" | "diff"): BStr {
    const { repo, session } = this;
    const name = what === "raw" ? session.mail : "patch";
    try {
      return bin(repo.ctx.fs.readFile(session.path(name)));
    } catch (e) {
      throw fatal(`failed to read '${session.shown(name)}': ${strerror(e)}`);
    }
  }
}

const signed = (repo: Repository, message: BStr): BStr => signOff(message, repo.ident("committer"), new TrailerConfig(repo.config, repo.ctx));

/** The changes of a commit as a patch that can be merged. */
function changesOf(repo: Repository, oid: Oid): BStr {
  const { parents, tree } = repo.node(oid);
  const d = new DiffOptions(repo);
  d.recursive = true;
  d.fullIndex = true;
  d.binary = true;
  d.addFormat("patch");
  d.finish();
  const out = new MemoryOutput();
  showDiff(diffcore(diffTrees(repo, parents.length ? repo.node(parents[0]!).tree : null, tree, d), d), d, { out });
  return out.text();
}
