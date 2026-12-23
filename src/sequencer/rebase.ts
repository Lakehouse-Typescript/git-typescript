import { authorOf } from "../commit/draft.js";
import { runGit } from "../cli/nested.js";
import { createCommit, postRewrite, reflogAction } from "../commit/create.js";
import { cleanupMode, commentPrefix, type Cleanup } from "../commit/message.js";
import { deferMaintenance } from "../commit/maintenance.js";
import { DiffOptions } from "../diff/options.js";
import { diffTrees } from "../diff/compare.js";
import { diffcore } from "../diff/diffcore.js";
import { showDiff } from "../diff/output.js";
import { splitIdent, type Ident } from "../ident.js";
import { stagedPaths } from "../merge/apply.js";
import { reportLocalChanges } from "../merge/autostash.js";
import { runRerere } from "../merge/rerere.js";
import { conflictNote, writeMergeMessage } from "../merge/state.js";
import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { revisions } from "../revision/parse.js";
import { adviceOn } from "../util/advice.js";
import { bin, type BStr } from "../util/bytes.js";
import { ExitError, fatal, GitError, strerror } from "../util/errors.js";
import { removeFile, writeText } from "../util/fsutil.js";
import { formatTz } from "../util/date.js";
import { MemoryOutput } from "../util/io.js";
import { shQuote } from "../util/quote.js";
import { commitDirectly, commitNested, type DirectCommit, type NestedCommit } from "./commit.js";
import { finishRebase } from "./rebase-finish.js";
import { mergeStep } from "./rebase-merge.js";
import type { RebaseOptions, RebaseState } from "./rebase-state.js";
import { configuredCleanup, labelOf, namedCommit, revertMessage, withTrailers, type NamedCommit } from "./message.js";
import { Site, usesTrees } from "./site.js";
import { SquashChain } from "./squash.js";
import { readRefs, TODO, TodoEditor, writeRefs } from "./todo-edit.js";
import { formatItem, formatTodo, meldsNext, type TodoItem } from "./todo.js";

export const RESOLVE = `Resolve all conflicts manually, mark them as resolved with
"git add/rm <conflicted_files>", then run "git rebase --continue".
You can instead skip this commit: run "git rebase --skip".
To abort and get back to the state before "git rebase", run "git rebase --abort".`;
export const REWRITTEN = "refs/rewritten/";

/** What became of one line of the list. "again": it could not be started and stays in the list. */
export type StepResult = { stop: number; again?: boolean } | null;

/** Carries out the list of things to do, one after the other. */
export class Rebase {
  readonly site: Site;
  readonly chain: SquashChain;
  readonly action: BStr;
  list: TodoItem[] = [];
  /** The list as it was last written. */
  private written: BStr | null = null;
  private done = 0;
  private total = 0;

  constructor(
    readonly repo: Repository,
    readonly state: RebaseState,
    readonly o: RebaseOptions,
  ) {
    this.site = new Site(repo);
    this.chain = new SquashChain(repo, state);
    this.action = reflogAction(repo, "rebase");
  }

  /** What the reflog says about a step. */
  reflog(kind: string): BStr {
    return `${this.action} (${kind})`;
  }

  // ---- the list

  /** Read the list back from its file. Null when it makes no sense, which was printed. */
  load(): TodoItem[] | null {
    const { repo, state } = this;
    let text: BStr;
    try {
      text = bin(repo.ctx.fs.readFile(state.path(TODO)));
    } catch (e) {
      repo.ctx.error(`could not open '${repo.shownGitPath(`${state.name}/${TODO}`)}': ${strerror(e)}`);
      return null;
    }
    const editor = new TodoEditor(repo, state);
    const items = editor.parse(text);
    if (items === null) {
      repo.ctx.error("please fix this using 'git rebase --edit-todo'.");
      return null;
    }
    this.count(items);
    if (!editor.recheck(items)) return null;
    this.written = text;
    this.list = items;
    return items;
  }

  /** Find out how far things are when `list` is what is left. */
  private count(list: readonly TodoItem[]): void {
    this.done = (this.state.read("done") ?? "").split("\n").filter((l) => l !== "").length;
    this.total = this.done + list.filter((t) => t.kind !== "comment").length;
    this.state.write("end", `${this.total}\n`);
  }

  /** Note which line is being worked on. */
  private advance(t: TodoItem): void {
    const { state } = this;
    this.list = this.list.slice(1);
    this.save();
    state.append("done", `${formatItem(this.repo, t, { asRead: true })}\n`);
    if (t.kind === "comment") return;
    state.write("msgnum", `${++this.done}\n`);
  }
  private save(): void {
    this.written = formatTodo(this.repo, this.list, { asRead: true });
    this.state.write(TODO, this.written);
  }
  /** Put a line back that could not be carried out. It counts as done nevertheless. */
  private putBack(t: TodoItem): void {
    this.list = [t, ...this.list];
    this.save();
    if (t.oid !== null) this.setCurrent(t.oid);
  }

  /** Work the list off. `skipped` counts the lines that were left out at the start, blank ones too. */
  async run(skipped = 0): Promise<number> {
    const { state, repo, o } = this;
    this.count(this.list);
    this.done = Math.max(this.done, skipped);
    state.write("msgnum", `${this.done}\n`);
    for (let t = this.list[0]; t; t = this.list[0]) {
      this.advance(t);
      if (t.kind === "comment") continue;
      if (!o.quiet) repo.ctx.err(`Rebasing (${this.done}/${this.total})${o.verbose ? "\n" : "\r"}`);
      for (const f of ["message", "author-script", "stopped-sha", "amend", "patch"]) state.remove(f);
      if (t.kind !== "noop") removeFile(repo.ctx.fs, repo.gitPath("MERGE_HEAD"));
      const r = await this.step(t);
      if (r === null) continue;
      if (r.again) this.reschedule(t);
      return r.stop;
    }
    return finishRebase(this);
  }

  /** Let REBASE_HEAD name the commit being worked on. */
  private setCurrent(oid: Oid | null): void {
    this.repo.refs.setNote("REBASE_HEAD", oid);
  }

  private reschedule(t: TodoItem): void {
    const { repo } = this;
    this.putBack(t);
    if (adviceOn(repo.ctx, repo.config, "rebaseTodoError")) {
      repo.ctx.hint(`Could not execute the todo command\n\n    ${formatItem(repo, t, { asRead: true })}\n\nIt has been rescheduled; To edit the command before continuing, please\nedit the todo list first:\n\n    git rebase --edit-todo\n    git rebase --continue`);
    }
  }

  private async step(t: TodoItem): Promise<StepResult> {
    switch (t.kind) {
      case "pick": case "revert": case "edit": case "reword": case "fixup": case "squash":
        return this.apply(t);
      case "exec":
        return this.exec(t);
      case "break": {
        const head = this.repo.head();
        this.repo.ctx.err(`Stopped at ${head === null ? "HEAD" : labelOf(namedCommit(this.repo, head))}\n`);
        return { stop: 0 };
      }
      case "label":
        return this.label(t.arg);
      case "reset":
        return this.reset(t);
      case "merge":
        return mergeStep(this, t);
      case "update-ref":
        this.updateRef(t.arg);
        return null;
      default:
        return null;
    }
  }

  head(): Oid {
    const h = this.repo.head();
    if (h === null) throw fatal("Cannot read HEAD");
    return h;
  }


  // ---- applying a commit

  private async apply(t: TodoItem): Promise<StepResult> {
    const { repo, site, o, chain } = this;
    const { ctx } = repo;
    const oid = t.oid!;
    const c = namedCommit(repo, oid);
    const head = repo.head();
    if (site.ix.unmerged()) {
      ctx.error("Rebasing is not possible because you have unmerged files.");
      return { stop: 1, again: true };
    }
    const headTree = head === null ? repo.algo.emptyTree : repo.node(head).tree;
    const { parents, tree } = repo.node(oid);
    const parent = parents[0] ?? null;
    const melds = t.kind === "fixup" || t.kind === "squash";
    const root = head === null || head === o.root;
    if (o.fastForward && !melds && t.kind !== "revert" && (parent === null ? root : parent === head)) {
      if (!site.move(headTree, tree, "merge")) {
        this.state.writeAuthor(authorOf(repo, oid));
        return { stop: 1, again: true };
      }
      repo.refs.update("HEAD", oid, head, { message: `${this.action}: fast-forward` });
      return this.afterPick(t, c, true);
    }
    if (melds && root) {
      ctx.error(head === null ? "need a HEAD to fixup" : "cannot fixup root commit");
      return { stop: 1, again: true };
    }
    if (melds) {
      chain.add(t, c.message, head!, (m) => this.complete(m));
      if (chain.single === null && !meldsNext(this.list)) writeText(ctx.fs, repo.gitPath("SQUASH_MSG"), chain.text);
    }
    const base = parent === null ? repo.algo.emptyTree : repo.node(parent).tree;
    const text = melds ? chain.text : this.complete(t.kind === "revert" ? revertMessage(repo, c, null, false) : c.message);
    const own = labelOf(c);
    const before = parent === null ? "(empty tree)" : `parent of ${own}`;
    const forward = { base, theirs: tree, labels: { base: before, ours: "HEAD", theirs: own }, commits: { base: parent ?? base, theirs: oid } };
    const backward = { base: tree, theirs: base, labels: { base: own, ours: "HEAD", theirs: before }, commits: { base: oid, theirs: parent ?? base } };
    const outcome = await site.apply(headTree, t.kind === "revert" ? backward : forward, { ...o, quiet: true });
    if (outcome === "failed") {
      writeMergeMessage(repo, text);
      this.complain(t, c);
    }
    if (outcome === "refused" || outcome === "failed") {
      this.state.writeAuthor(authorOf(repo, oid));
      return { stop: 1, again: true };
    }
    if (outcome === "conflict") return this.conflict(t, c, text, melds);
    const now = site.ix.writeTree();
    const unchanged = now === headTree;
    if (unchanged && base !== tree && (o.dropRedundant || !(o.keepRedundant || melds))) {
      if (!o.dropRedundant) return this.empty(t, c, text);
      ctx.err(`dropping ${oid} ${c.subject} -- patch contents already upstream\n`);
      repo.refs.setNote("AUTO_MERGE", null);
      if (!meldsNext(this.list)) {
        if (melds && !(await this.leaveOut(head!))) return { stop: 1, again: true };
        this.flushRewritten();
      }
      if (t.kind !== "edit") return null;
      ctx.err(`Stopped at ${c.short}...  ${t.arg}\n`);
      return this.stopWith(t, c, 0, false);
    }
    if (melds) return this.meld(t, head!, now, unchanged && (base === tree || o.keepRedundant));
    const made = this.commit({ tree: now, parents: root ? [] : [head], message: text, author: this.author(authorOf(repo, oid)), old: head, cleanup: this.cleanup, action: this.reflog(t.kind), picked: t.kind === "revert" ? null : oid });
    if (made === null) return this.uncommitted(t, c, text);
    return this.afterPick(t, c, false);
  }

  /** How messages are tidied that nobody edits. */
  get cleanup(): Cleanup {
    const mode = configuredCleanup(this.repo, { warn: false });
    if (mode !== null) return cleanupMode(mode, false);
    return this.o.signOff ? "whitespace" : "verbatim";
  }
  /** The message with the trailers that were asked for. */
  complete(message: BStr): BStr {
    return withTrailers(this.repo, message, { origin: null, signOff: this.o.signOff, trailers: this.o.trailers });
  }

  author(line: BStr): Ident | BStr {
    if (!this.o.ignoreDate) return line;
    const { clock } = this.repo.ctx;
    const now = clock.now();
    const { name, email } = splitIdent(line) ?? { name: "", email: "" };
    return { name, email, date: { time: now, tz: clock.offset(now) } };
  }
  /** Dates for commits, as --committer-date-is-author-date wants them. */
  private committer(author: Ident | BStr): Ident | undefined {
    if (!this.o.committerDateIsAuthorDate) return undefined;
    const date = typeof author === "string" ? splitIdent(author)?.date : author.date;
    return { ...this.repo.ident("committer"), ...(date ? { date } : {}) };
  }

  commit(c: DirectCommit & { author: Ident | BStr }): Oid | null {
    const committer = this.committer(c.author);
    const { sign } = this.o;
    try {
      const oid = commitDirectly(this.repo, { ...c, ...(committer ? { committer } : {}), ...(sign === null ? {} : { sign }) });
      if (oid !== null) removeFile(this.repo.ctx.fs, this.repo.gitPath("MERGE_MSG"));
      return oid;
    } catch (e) {
      if (!(e instanceof GitError)) throw e;
      this.repo.ctx.error(e.message);
      return null;
    }
  }

  /** Bring the dates for a new commit in line with the options. */
  dated(author: Record<string, BStr>): Record<string, BStr> {
    const { o, repo } = this;
    const env = { ...author };
    const now = repo.ctx.clock.now();
    if (o.ignoreDate) env["GIT_AUTHOR_DATE"] = `@${now} ${formatTz(repo.ctx.clock.offset(now))}`;
    if (o.committerDateIsAuthorDate) env["GIT_COMMITTER_DATE"] = env["GIT_AUTHOR_DATE"]!;
    return env;
  }

  /** `date` is the date of the author, unless `c` has one. */
  async nested(kind: string, c: NestedCommit, date?: BStr): Promise<number> {
    const { o, repo, site } = this;
    const env: Record<string, BStr> = { GIT_REFLOG_ACTION: this.reflog(kind) };
    if (c.env) Object.assign(env, this.dated(c.env));
    else if (date !== undefined && o.committerDateIsAuthorDate) env["GIT_COMMITTER_DATE"] = this.dated({ GIT_AUTHOR_DATE: date })["GIT_COMMITTER_DATE"]!;
    const status = await commitNested(repo, { sign: o.sign, allowEmpty: true, allowEmptyMessage: !c.edit, ...c, env });
    site.forget();
    if (c.edit) this.reread();
    return status;
  }

  authorDate(oid: Oid): BStr | undefined {
    const date = splitIdent(this.repo.commit(oid).author)?.rawDate;
    return date ? `@${date}` : undefined;
  }

  private async afterPick(t: TodoItem, c: NamedCommit, forwarded: boolean): Promise<StepResult> {
    if (t.kind === "edit") {
      if (!forwarded) this.state.write("message", this.complete(c.message));
      this.repo.ctx.err(`Stopped at ${c.short}...  ${t.arg}\n`);
      return this.stopWith(t, c, 0, true);
    }
    if (t.kind === "reword") {
      const status = await this.nested("reword", { edit: true, amend: true, verify: true }, this.authorDate(this.head()));
      if (status !== 0) {
        if (!forwarded) this.state.write("message", this.complete(c.message));
        return this.stopWith(t, c, 1, forwarded);
      }
    }
    this.record(c.oid);
    return null;
  }

  /** Commit the changes of `t` together with the ones before. */
  private async meld(t: TodoItem, head: Oid, tree: Oid, allowEmpty: boolean): Promise<StepResult> {
    const { repo, chain } = this;
    const more = meldsNext(this.list);
    const author = authorOf(repo, head);
    const { parents } = repo.node(head);
    const { single } = chain;
    const emptied = !allowEmpty && tree === (parents[0] === undefined ? repo.algo.emptyTree : repo.node(parents[0]).tree);
    if (!emptied && (more || single !== null)) {
      const message = more ? chain.text : single!;
      const made = this.commit({ tree, parents, message, author: this.author(author), old: head, cleanup: this.cleanup, action: this.reflog(t.kind) });
      if (made === null) return { stop: 1 };
      postRewrite(repo, "amend", [[head, made]]);
    } else {
      writeMergeMessage(repo, chain.text);
      this.state.write("message", chain.text);
      this.setCurrent(t.oid);
      const edit = !more && single === null;
      const status = await this.nested(t.kind, { edit, hushed: !edit, amend: true, allowEmpty, file: edit ? repo.gitPath("SQUASH_MSG") : chain.file }, this.authorDate(t.oid!));
      if (status !== 0) return this.stopWith(t, namedCommit(repo, t.oid!), 1, true);
      this.setCurrent(null);
    }
    if (!more) chain.forget();
    this.record(t.oid!);
    return null;
  }

  /** The last addition to a commit is left out. What came before still needs its message. */
  private async leaveOut(head: Oid): Promise<boolean> {
    const { repo, chain } = this;
    for (const f of ["MERGE_MSG", "MERGE_LABELS"]) removeFile(repo.ctx.fs, repo.gitPath(f));
    chain.dropLast(head);
    if (meldsNext(this.list)) return true;
    if (chain.length > 0) {
      const edit = chain.edits;
      const status = await this.nested("continue", { edit, amend: true, file: chain.file, cleanup: edit ? null : "strip", hushed: !edit }, this.authorDate(head));
      if (status !== 0) {
        repo.ctx.error("could not commit staged changes.");
        return false;
      }
    }
    chain.forget();
    this.flushRewritten();
    return true;
  }

  // ---- stopping

  private conflict(t: TodoItem, c: NamedCommit, text: BStr, melds: boolean): StepResult {
    const { repo, site, o, state } = this;
    const { config } = repo;
    const note = !melds && usesTrees(o.strategy) ? conflictNote(site.ix, config.get("commit.cleanup") === "scissors", commentPrefix(repo)) : "";
    writeMergeMessage(repo, text + note);
    state.write("message", text + note);
    this.complain(t, c);
    runRerere(repo, o.rerereAutoupdate);
    site.forget();
    return this.stopWith(t, c, 1, melds);
  }
  private complain(t: TodoItem, c: NamedCommit): void {
    const { ctx, config } = this.repo;
    ctx.error(`could not ${t.kind === "revert" ? "revert" : "apply"} ${c.short}... ${c.subject}`);
    if (adviceOn(ctx, config, "mergeConflict")) ctx.hint(`${RESOLVE}
Disable this message with "git config set --global advice.mergeConflict false"`);
  }

  private async empty(t: TodoItem, c: NamedCommit, text: BStr): Promise<StepResult> {
    this.leaveMessage(t, c, text);
    this.setCurrent(c.oid);
    await this.nested(t.kind, { edit: false, allowEmpty: false, hushed: true, file: this.repo.gitPath("MERGE_MSG"), cleanup: "verbatim" });
    return this.stopWith(t, c, 1, false);
  }

  private leaveMessage(t: TodoItem, c: NamedCommit, text: BStr): void {
    const { repo, state } = this;
    writeMergeMessage(repo, text);
    state.write("message", text);
    if (t.kind !== "revert") repo.refs.setNote("CHERRY_PICK_HEAD", c.oid);
  }
  private uncommitted(t: TodoItem, c: NamedCommit, text: BStr): StepResult {
    this.leaveMessage(t, c, text);
    return this.stopWith(t, c, 1, false);
  }

  /** Leave everything the user needs to go on by hand. */
  stopWith(t: TodoItem, c: NamedCommit, status: number, amend: boolean): StepResult {
    const { repo, state, o } = this;
    const { ctx } = repo;
    this.describe(c.oid);
    if (amend) {
      state.write("amend", `${this.head()}\n`);
      const sign = o.sign === null || o.sign === false ? "" : shQuote(`-S${o.sign}`);
      ctx.err(`You can amend the commit now, with\n\n  git commit --amend ${sign}\n\nOnce you are satisfied with your changes, run\n\n  git rebase --continue\n`);
    } else if (status) ctx.err(`Could not apply ${c.short}... ${t.arg}\n`);
    return { stop: status };
  }

  /** Files about the commit in question. */
  private describe(oid: Oid): void {
    const { repo, state } = this;
    state.writeAuthor(authorOf(repo, oid));
    state.write("stopped-sha", `${oid}\n`);
    this.setCurrent(oid);
    const out = new MemoryOutput();
    const { parents, tree } = repo.node(oid);
    if (parents.length === 1) {
      const d = new DiffOptions(repo);
      d.recursive = true;
      d.addFormat("patch");
      d.finish();
      showDiff(diffcore(diffTrees(repo, repo.node(parents[0]!).tree, tree, d), d), d, { out });
    }
    state.write("patch", out.text());
    if (!state.has("message")) state.write("message", `${namedCommit(repo, oid).message}\n`);
  }

  // ---- the other commands

  private exec(t: TodoItem): StepResult {
    const { repo, site, o, state } = this;
    const { ctx } = repo;
    if (!o.quiet) ctx.err(`Executing: ${t.arg}\n`);
    const env: Record<string, BStr> = { ...ctx.env, ...deferMaintenance(ctx.env) };
    if (repo.layout.explicit || repo.gitDir !== `${repo.workTree}/.git`) {
      env["GIT_DIR"] = repo.gitDir;
      if (repo.workTree !== null) env["GIT_WORK_TREE"] = repo.workTree;
    }
    const { status, error, signal } = ctx.run([t.arg], { shell: true, cwd: repo.workTree ?? ctx.cwd, env, stdin: "inherit", stdout: "inherit", stderr: "inherit" });
    if (error !== undefined) ctx.cannotRun(t.arg, error);
    // Signals that come from the keyboard or a closed pipe need no explanation.
    else if (signal !== null && ![130, 131, 141].includes(status)) ctx.error(`${t.arg} died of signal ${status - 128}`);
    repo.odb.refresh();
    site.forget();
    this.reread();
    site.refresh();
    const dirty = reportLocalChanges(repo, site.ix, site.wt, "cannot rebase");
    if (status !== 0) {
      ctx.warning(`execution failed: ${t.arg}\n${dirty ? "and made changes to the index and/or the working tree.\n" : ""}You can fix the problem, and then run\n\n  git rebase --continue\n\n`);
      return { stop: 1, again: o.reschedule };
    }
    if (!dirty) return null;
    ctx.warning(`execution succeeded: ${t.arg}\nbut left changes to the index and/or the working tree.\nCommit or stash your changes, and then run\n\n  git rebase --continue\n\n`);
    state.remove("author-script");
    return { stop: 1, again: o.reschedule };
  }
  /** Somebody may have edited the list meanwhile. */
  private reread(): void {
    const text = this.state.read(TODO);
    if (text === this.written) return;
    if (this.load() === null) throw new ExitError(1);
  }

  private label(name: BStr): StepResult {
    const { repo, state } = this;
    const ref = REWRITTEN + name;
    const head = repo.head();
    if (head === null) {
      repo.ctx.error("could not read HEAD");
      return { stop: 1, again: true };
    }
    repo.refs.update(ref, head, undefined, { message: `${this.reflog("label")} '${name}'` });
    if (!(state.read("refs-to-delete") ?? "").split("\n").includes(ref)) state.append("refs-to-delete", `${ref}\n`);
    return null;
  }

  /** The commit a label or a revision stands for. */
  lookup(name: BStr): Oid | null {
    const { repo } = this;
    const own = repo.refs.oid(REWRITTEN + name);
    if (own !== null) return own;
    const found = revisions(repo).find(name, { want: "committish" });
    const oid = found && repo.peelTo(found.oid, "commit");
    if (found && oid === null) repo.ctx.error(`object ${found.oid} is a ${repo.odb.info(found.oid).type}, not a commit`);
    return oid ?? null;
  }

  private reset(t: TodoItem): StepResult {
    const { repo, site, o, state } = this;
    let to: Oid | null;
    let name = t.arg;
    if (name === "[new root]") {
      if (o.root === null) {
        o.root = newRoot(repo);
        state.write("squash-onto", `${o.root}\n`);
      }
      to = o.root;
    } else {
      name = name.replace(/[ \t].*$/, "");
      to = this.lookup(name);
      if (to === null) {
        repo.ctx.error(`could not resolve '${name}'`);
        return { stop: 1, again: true };
      }
    }
    const head = repo.head();
    if (!site.move(head === null ? repo.algo.emptyTree : repo.node(head).tree, repo.node(to).tree, "reset")) return { stop: 1, again: true };
    repo.refs.update("HEAD", to, head, { message: `${this.reflog("reset")}: '${name}'` });
    return null;
  }

  private updateRef(name: BStr): void {
    writeRefs(this.state, readRefs(this.state).map((r) => (r.name === name ? { ...r, now: this.head() } : r)));
  }

  // ---- which commits were replaced

  record(old: Oid): void {
    this.state.append("rewritten-pending", `${old}\n`);
    if (!meldsNext(this.list)) this.flushRewritten();
  }
  flushRewritten(): void {
    const { state } = this;
    const pending = (state.read("rewritten-pending") ?? "").split("\n").filter((l) => l !== "");
    if (!pending.length) return;
    const now = this.head();
    state.append("rewritten-list", pending.map((p) => `${p} ${now}\n`).join(""));
    state.remove("rewritten-pending");
  }

  // ---- going on after a stop

  async proceed(skipping: boolean): Promise<number> {
    const { state, repo, site } = this;
    if (this.load() === null) return 1;
    site.refresh();
    const again = await this.settle(skipping);
    if (again !== null) return again;
    for (const ref of ["AUTO_MERGE", "REBASE_HEAD"]) repo.refs.setNote(ref, null);
    const stopped = state.line("stopped-sha");
    if (stopped !== null) this.record(stopped);
    state.remove("stopped-sha");
    if (repo.refs.note("CHERRY_PICK_HEAD") !== null) repo.refs.setNote("CHERRY_PICK_HEAD", null);
    return this.run();
  }

  /** Commit what was resolved or changed. */
  private async settle(skipping: boolean): Promise<number | null> {
    const { state, repo, site, chain, o } = this;
    const { ctx } = repo;
    const head = this.head();
    const changed = stagedPaths(repo, site.ix, repo.node(head).tree).length > 0;
    const amend = state.line("amend");
    const melding = chain.length > 0;
    if (amend !== null && head === amend && !changed && melding) return (await this.leaveOut(head)) ? null : 1;
    if (skipping || !changed) {
      if (!repo.refs.note("MERGE_HEAD") || !state.has("message")) {
        for (const f of ["MERGE_MSG", "MERGE_LABELS"]) removeFile(ctx.fs, repo.gitPath(f));
        if (melding) chain.forget();
        return null;
      }
      if (skipping) return null;
    }
    if (amend !== null && head !== amend) {
      ctx.error("\nYou have uncommitted changes in your working tree. Please, commit them\nfirst and then run 'git rebase --continue' again.");
      return 1;
    }
    const known = state.has("message");
    const env = known ? state.readAuthor() : null;
    if (env === null) {
      const sign = o.sign === null || o.sign === false ? "" : shQuote(`-S${o.sign}`);
      ctx.error(`you have staged changes in your working tree\nIf these changes are meant to be squashed into the previous commit, run:\n\n  git commit --amend ${sign}\n\nIf they are meant to go into a new commit, run:\n\n  git commit ${sign}\n\nIn both cases, once you're done, continue with:\n\n  git rebase --continue\n`);
      if (known) ctx.error("could not commit staged changes.");
      return 1;
    }
    const status = await this.nested("continue", { edit: true, amend: amend !== null, file: state.path("message"), ...(amend === null ? { env } : {}) }, env["GIT_AUTHOR_DATE"]);
    if (status !== 0) {
      ctx.error("could not commit staged changes.");
      return 1;
    }
    for (const f of ["MERGE_HEAD", "MERGE_MODE", "MERGE_MSG"]) removeFile(ctx.fs, repo.gitPath(f));
    if (melding) chain.forget();
    return null;
  }

  /** Run another command of ours in the work tree. */
  async git(args: readonly BStr[], env: Record<string, BStr> = {}): Promise<number> {
    const { repo } = this;
    const { status } = await runGit(repo.ctx, args, { cwd: repo.workTree ?? repo.ctx.cwd, stdin: "inherit", stdout: "inherit", env: { ...deferMaintenance(repo.ctx.env), ...env } });
    this.site.forget();
    return status;
  }
}

/** A commit without files or parents, to stand on until there is a real root. */
export function newRoot(repo: Repository): Oid {
  return createCommit(repo, { tree: repo.algo.emptyTree, parents: [], message: "", sign: false });
}
