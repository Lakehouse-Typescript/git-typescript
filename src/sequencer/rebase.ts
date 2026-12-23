import { runGit } from "../cli/nested.js";
import { createCommit, reflogAction } from "../commit/create.js";
import { commentPrefix } from "../commit/message.js";
import { deferMaintenance } from "../commit/maintenance.js";
import { DiffOptions } from "../diff/options.js";
import { diffTrees } from "../diff/compare.js";
import { diffcore } from "../diff/diffcore.js";
import { showDiff } from "../diff/output.js";
import { splitIdent, type Ident } from "../ident.js";
import { stagedPaths } from "../merge/apply.js";
import { hasLocalChanges, resetHard } from "../merge/autostash.js";
import { clearRerere, runRerere } from "../merge/rerere.js";
import { conflictNote, writeMergeMessage } from "../merge/state.js";
import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { revisions } from "../revision/parse.js";
import { formatCommit } from "../revision/pretty.js";
import { adviceOn } from "../util/advice.js";
import type { BStr } from "../util/bytes.js";
import { ExitError, fatal } from "../util/errors.js";
import { removeFile } from "../util/fsutil.js";
import { MemoryOutput } from "../util/io.js";
import { commitDirectly, commitNested, type DirectCommit, type NestedCommit } from "./commit.js";
import { finishRebase } from "./rebase-finish.js";
import { mergeStep } from "./rebase-merge.js";
import type { RebaseOptions, RebaseState } from "./rebase-state.js";
import { labelOf, namedCommit, withTrailers, type NamedCommit } from "./message.js";
import { Site, usesTrees } from "./site.js";
import { SquashChain } from "./squash.js";
import { explainFix, readRefs, TODO, TodoEditor, writeRefs } from "./todo-edit.js";
import { formatItem, formatTodo, type TodoItem } from "./todo.js";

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
    const text = this.state.read(TODO);
    const editor = new TodoEditor(this.repo, this.state);
    const items = editor.parse(text ?? "");
    if (items === null) {
      explainFix(this.repo);
      return null;
    }
    if (!editor.recheck(items)) return null;
    this.written = text;
    this.list = items;
    return items;
  }

  /** Note which line is being worked on. */
  private advance(t: TodoItem): void {
    const { state } = this;
    this.list = this.list.slice(1);
    this.save();
    if (t.kind === "comment") return;
    state.append("done", `${formatItem(this.repo, t)}\n`);
    state.write("msgnum", `${++this.done}\n`);
  }
  private save(): void {
    this.written = formatTodo(this.repo, this.list);
    this.state.write(TODO, this.written);
  }
  /** Put a line back that could not be carried out. */
  private putBack(t: TodoItem): void {
    const { state } = this;
    this.list = [t, ...this.list];
    this.save();
    const done = (state.read("done") ?? "").split("\n");
    done.splice(-2, 1);
    state.write("done", done.join("\n"));
    state.write("msgnum", `${--this.done}\n`);
  }

  async run(): Promise<number> {
    const { state, repo, o } = this;
    const real = (l: readonly TodoItem[]): number => l.filter((t) => t.kind !== "comment").length;
    this.done = (state.read("done") ?? "").split("\n").filter((l) => l !== "").length;
    this.total = this.done + real(this.list);
    state.write("msgnum", `${this.done}\n`);
    state.write("end", `${this.total}\n`);
    for (let t = this.list[0]; t; t = this.list[0]) {
      this.advance(t);
      if (t.kind === "comment") continue;
      if (t.kind !== "noop" && t.kind !== "drop" && !o.quiet) repo.ctx.err(`Rebasing (${this.done}/${this.total})${o.verbose ? "\n" : "\r"}`);
      for (const f of ["message", "author-script", "stopped-sha", "amend", "patch"]) state.remove(f);
      if (repo.refs.readRaw("REBASE_HEAD")) repo.refs.delete("REBASE_HEAD", undefined, { noDeref: true, skipLog: true });
      const r = await this.step(t);
      if (r === null) continue;
      if (r.again) this.reschedule(t);
      return r.stop;
    }
    return finishRebase(this);
  }

  private reschedule(t: TodoItem): void {
    const { repo } = this;
    this.putBack(t);
    if (adviceOn(repo.ctx, repo.config, "rebaseTodoError")) {
      repo.ctx.hint(`Could not execute the todo command\n\n    ${formatItem(repo, t)}\n\nIt has been rescheduled; To edit the command before continuing, please\nedit the todo list first:\n\n    git rebase --edit-todo\n    git rebase --continue`);
    }
  }

  private async step(t: TodoItem): Promise<StepResult> {
    switch (t.kind) {
      case "pick": case "revert": case "edit": case "reword": case "fixup": case "squash":
        return this.apply(t);
      case "exec":
        return this.exec(t);
      case "break": {
        const head = this.head();
        this.repo.ctx.err(`Stopped at ${labelOf(namedCommit(this.repo, head))}\n`);
        return { stop: 0 };
      }
      case "label":
        this.label(t.arg);
        return null;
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
    if (h === null) throw fatal("cannot rebase without a current revision");
    return h;
  }

  /** Whether the next line that does something melds into the same commit. */
  private meldsOn(): boolean {
    const next = this.list.find((t) => t.kind !== "comment" && t.kind !== "noop" && t.kind !== "drop");
    return next !== undefined && (next.kind === "fixup" || next.kind === "squash");
  }

  // ---- applying a commit

  private async apply(t: TodoItem): Promise<StepResult> {
    const { repo, site, o, chain } = this;
    const { ctx } = repo;
    const oid = t.oid!;
    const c = namedCommit(repo, oid);
    const head = this.head();
    if (site.ix.unmerged()) {
      ctx.error("Rebasing is not possible because you have unmerged files.");
      return { stop: 1, again: true };
    }
    const headTree = repo.node(head).tree;
    const { parents, tree } = repo.node(oid);
    const parent = parents[0] ?? null;
    const melds = t.kind === "fixup" || t.kind === "squash";
    const root = head === o.root;
    if (o.fastForward && !melds && t.kind !== "revert" && (parent === null ? root : parent === head)) {
      if (!site.move(headTree, tree, "merge")) return { stop: 1, again: true };
      repo.refs.update("HEAD", oid, head, { message: `${this.action}: fast-forward` });
      return this.afterPick(t, c, true);
    }
    if (melds) chain.add(t, head);
    const base = parent === null ? repo.algo.emptyTree : repo.node(parent).tree;
    const text = melds ? chain.text : this.complete(c.message);
    const own = labelOf(c);
    const before = parent === null ? "(empty tree)" : `parent of ${own}`;
    const forward = { base, theirs: tree, labels: { base: before, ours: "HEAD", theirs: own }, commits: { base: parent ?? base, theirs: oid } };
    const backward = { base: tree, theirs: base, labels: { base: own, ours: "HEAD", theirs: before }, commits: { base: oid, theirs: parent ?? base } };
    const outcome = await site.apply(headTree, t.kind === "revert" ? backward : forward, o);
    if (outcome === "failed") ctx.error(`could not ${t.kind === "revert" ? "revert" : "apply"} ${c.short}... ${c.subject}`);
    if (outcome === "refused" || outcome === "failed") {
      if (melds) chain.dropLast();
      return { stop: 1, again: true };
    }
    if (outcome === "conflict") return this.conflict(t, c, text, melds);
    const now = site.ix.writeTree();
    const unchanged = now === headTree;
    if (unchanged && base !== tree && !o.keepRedundant) {
      if (!o.dropRedundant) return this.empty(t, c, text);
      ctx.err(`dropping ${oid} ${c.subject} -- patch contents already upstream\n`);
      if (melds) chain.dropLast();
      return null;
    }
    if (melds) return this.meld(t, head, now);
    const made = this.commit({ tree: now, parents: root ? [] : [head], message: text, author: this.author(repo.commit(oid).author), old: head, cleanup: this.adds ? "whitespace" : "verbatim", action: this.reflog(t.kind) });
    if (made === null) return { stop: 1 };
    return this.afterPick(t, c, false);
  }

  private get adds(): boolean {
    return this.o.signOff || this.o.trailers.length > 0;
  }
  /** The message with the trailers that were asked for. */
  complete(message: BStr): BStr {
    return withTrailers(this.repo, message, { origin: null, signOff: this.o.signOff, trailers: this.o.trailers });
  }

  author(line: BStr): Ident | BStr {
    if (!this.o.ignoreDate) return line;
    const { name, email } = splitIdent(line) ?? { name: "", email: "" };
    return { name, email, date: { time: this.repo.ctx.clock.now(), tz: this.repo.ident("committer").date.tz } };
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
    return commitDirectly(this.repo, { ...c, ...(committer ? { committer } : {}), ...(sign === null ? {} : { sign }) });
  }

  async nested(kind: string, c: NestedCommit, author?: BStr): Promise<number> {
    const { o, repo, site } = this;
    const env: Record<string, BStr> = { GIT_REFLOG_ACTION: this.reflog(kind), ...c.env };
    const date = (author === undefined ? null : splitIdent(author)?.rawDate) ?? null;
    if (o.committerDateIsAuthorDate && date !== null) env["GIT_COMMITTER_DATE"] = `@${date}`;
    const status = await commitNested(repo, { sign: o.sign, allowEmpty: true, allowEmptyMessage: true, ...c, env });
    site.forget();
    return status;
  }

  private async afterPick(t: TodoItem, c: NamedCommit, forwarded: boolean): Promise<StepResult> {
    if (t.kind === "edit") {
      if (!forwarded) this.state.write("message", this.complete(c.message));
      this.repo.ctx.err(`Stopped at ${c.short}...  ${t.arg}\n`);
      return this.stopWith(t, c, 0, true);
    }
    if (t.kind === "reword") {
      const status = await this.nested("reword", { edit: true, amend: true }, this.repo.commit(this.head()).author);
      if (status !== 0) {
        this.repo.ctx.err(`Could not amend commit after successfully picking ${c.short}... ${c.subject}\n`);
        return this.stopWith(t, c, 1, true);
      }
    }
    this.record(c.oid);
    return null;
  }

  /** Commit the changes of `t` together with the ones before. */
  private async meld(t: TodoItem, head: Oid, tree: Oid): Promise<StepResult> {
    const { repo, chain } = this;
    const more = this.meldsOn();
    const { author } = repo.commit(head);
    const { parents } = repo.node(head);
    const { single } = chain;
    if (more || single !== null) {
      const message = more ? chain.text : this.complete(single!);
      const made = this.commit({ tree, parents, message, author: this.author(author), old: head, cleanup: more ? "verbatim" : "whitespace", action: this.reflog(t.kind) });
      if (made === null) return { stop: 1 };
    } else {
      const status = await this.nested(t.kind, { edit: true, amend: true, file: chain.file }, author);
      if (status !== 0) return this.stopWith(t, namedCommit(repo, t.oid!), 1, true);
    }
    if (!more) chain.forget();
    this.record(t.oid!);
    return null;
  }

  // ---- stopping

  private conflict(t: TodoItem, c: NamedCommit, text: BStr, melds: boolean): StepResult {
    const { repo, site, o, state } = this;
    const { ctx, config } = repo;
    const note = !melds && usesTrees(o.strategy) ? conflictNote(site.ix, config.get("commit.cleanup") === "scissors", commentPrefix(repo)) : "";
    writeMergeMessage(repo, text + note);
    state.write("message", text + note);
    ctx.error(`could not ${t.kind === "revert" ? "revert" : "apply"} ${c.short}... ${c.subject}`);
    if (adviceOn(ctx, config, "mergeConflict")) this.conflictHelp();
    runRerere(repo, o.rerereAutoupdate);
    site.forget();
    return this.stopWith(t, c, 1, melds);
  }
  conflictHelp(): void {
    this.repo.ctx.hint(`${RESOLVE}
Disable this message with "git config set --global advice.mergeConflict false"`);
  }

  private async empty(t: TodoItem, c: NamedCommit, text: BStr): Promise<StepResult> {
    writeMergeMessage(this.repo, text);
    if (t.kind !== "revert") this.repo.refs.update("CHERRY_PICK_HEAD", c.oid, undefined, { noDeref: true, skipLog: true });
    await this.nested(t.kind, { edit: false, allowEmpty: false, allowEmptyMessage: true });
    return this.stopWith(t, c, 1, false);
  }

  /** Leave everything the user needs to go on by hand. */
  stopWith(t: TodoItem, c: NamedCommit, status: number, amend: boolean): StepResult {
    const { repo, state, o } = this;
    const { ctx } = repo;
    this.describe(c.oid);
    if (amend) {
      state.write("amend", `${this.head()}\n`);
      const sign = o.sign === null || o.sign === false ? "" : `-S${o.sign}`;
      ctx.err(`You can amend the commit now, with\n\n  git commit --amend ${sign}\n\nOnce you are satisfied with your changes, run\n\n  git rebase --continue\n`);
    } else if (status) ctx.err(`Could not apply ${c.short}... ${t.arg}\n`);
    return { stop: status };
  }

  /** Files about the commit in question. */
  private describe(oid: Oid): void {
    const { repo, state } = this;
    const c = repo.commit(oid);
    state.writeAuthor(c.author);
    state.write("stopped-sha", `${oid}\n`);
    repo.refs.update("REBASE_HEAD", oid, undefined, { noDeref: true, skipLog: true });
    const out = new MemoryOutput();
    const { parents, tree } = repo.node(oid);
    const d = new DiffOptions(repo);
    d.recursive = true;
    d.addFormat("patch");
    d.finish();
    const base = parents.length ? repo.node(parents[0]!).tree : null;
    showDiff(diffcore(diffTrees(repo, base, tree, d), d), d, { out });
    state.write("patch", out.text());
    if (!state.has("message")) state.write("message", `${formatCommit(repo, oid, { kind: "user", text: "%B" })}\n`);
  }

  // ---- the other commands

  private exec(t: TodoItem): StepResult {
    const { repo, site, o, state } = this;
    const { ctx } = repo;
    ctx.err(`Executing: ${t.arg}\n`);
    const env: Record<string, BStr> = { ...ctx.env, ...deferMaintenance(ctx.env) };
    if (repo.layout.explicit || repo.gitDir !== `${repo.workTree}/.git`) {
      env["GIT_DIR"] = repo.gitDir;
      if (repo.workTree !== null) env["GIT_WORK_TREE"] = repo.workTree;
    }
    const { status } = ctx.run([t.arg], { shell: true, cwd: repo.workTree ?? ctx.cwd, env, stdin: "inherit", stdout: "inherit", stderr: "inherit" });
    repo.odb.refresh();
    site.forget();
    this.reread();
    site.refresh();
    const dirty = this.reportDirty("cannot rebase");
    if (status !== 0) {
      ctx.warning(`execution failed: ${t.arg}\n${dirty ? "and made changes to the index and/or the working tree.\n" : ""}You can fix the problem, and then run\n\n  git rebase --continue\n\n`);
      return { stop: status === 127 ? 127 : 1, again: false, ...(o.reschedule && this.reput(t)) };
    }
    if (!dirty) return null;
    ctx.warning(`execution succeeded: ${t.arg}\nbut left changes to the index and/or the working tree.\nCommit or stash your changes, and then run\n\n  git rebase --continue\n\n`);
    state.remove("author-script");
    return { stop: 1 };
  }
  private reput(t: TodoItem): Record<string, never> {
    this.putBack(t);
    return {};
  }
  /** Somebody may have edited the list meanwhile. */
  private reread(): void {
    const text = this.state.read(TODO);
    if (text === this.written) return;
    if (this.load() === null) throw new ExitError(1);
    this.total = this.done + this.list.filter((t) => t.kind !== "comment").length;
    this.state.write("end", `${this.total}\n`);
  }

  /** Say what keeps a rebase from going on, if anything. */
  private reportDirty(what: string): boolean {
    const { repo, site } = this;
    const { staged, unstaged } = hasLocalChanges(repo, site.ix, site.wt);
    if (unstaged) repo.ctx.error(`${what}: You have unstaged changes.`);
    if (staged) repo.ctx.error(unstaged ? "additionally, your index contains uncommitted changes." : `${what}: Your index contains uncommitted changes.`);
    return staged || unstaged;
  }

  private label(name: BStr): void {
    const { repo, state } = this;
    const ref = REWRITTEN + name;
    repo.refs.update(ref, this.head(), undefined, { message: `${this.reflog("label")} '${name}'` });
    if (!(state.read("refs-to-delete") ?? "").split("\n").includes(ref)) state.append("refs-to-delete", `${ref}\n`);
  }

  /** The commit a label or a revision stands for. */
  lookup(name: BStr): Oid | null {
    const { repo } = this;
    const own = repo.refs.oid(REWRITTEN + name);
    if (own !== null) return own;
    return revisions(repo).tryCommit(name);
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
        return { stop: 1 };
      }
    }
    const head = this.head();
    if (!site.move(repo.node(head).tree, repo.node(to).tree, "rebase")) return { stop: 1, again: true };
    if (to !== head) repo.refs.update("HEAD", to, head, { message: `${this.reflog("reset")} '${name}'` });
    else repo.refs.update("HEAD", to, head, { message: `${this.reflog("reset")}: '${name}'` });
    return null;
  }

  private updateRef(name: BStr): void {
    writeRefs(this.state, readRefs(this.state).map((r) => (r.name === name ? { ...r, now: this.head() } : r)));
  }

  // ---- which commits were replaced

  record(old: Oid): void {
    this.state.append("rewritten-pending", `${old}\n`);
    if (!this.meldsOn()) this.flushRewritten();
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
    const stopped = state.line("stopped-sha");
    if (stopped !== null) this.record(stopped);
    state.remove("stopped-sha");
    if (repo.refs.readRaw("CHERRY_PICK_HEAD")) repo.refs.delete("CHERRY_PICK_HEAD", undefined, { noDeref: true, skipLog: true });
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
    let finishing = false;
    if (amend !== null && head === amend && !changed && melding) {
      // The last one is left out. What came before still needs its message.
      const more = this.meldsOn();
      chain.dropLast();
      if (chain.length > 0 && !more) finishing = true;
      state.remove("stopped-sha");
      if (!finishing) return null;
      const { single } = chain;
      if (single !== null) {
        const made = this.commit({ tree: repo.node(head).tree, parents: repo.node(head).parents, message: single, author: repo.commit(head).author, old: head, cleanup: "whitespace", action: this.reflog("continue") });
        if (made === null) return 1;
        chain.forget();
        this.flushRewritten();
        return null;
      }
      const status = await this.nested("continue", { edit: true, amend: true, file: chain.file }, repo.commit(head).author);
      if (status !== 0) {
        ctx.error("could not commit staged changes.");
        return 1;
      }
      chain.forget();
      this.flushRewritten();
      return null;
    }
    if (skipping || !changed) {
      if (!repo.refs.readRaw("MERGE_HEAD")) {
        for (const f of ["MERGE_MSG"]) removeFile(ctx.fs, repo.gitPath(f));
        return null;
      }
      if (skipping) return null;
    }
    if (amend !== null && head !== amend) {
      ctx.error("\nYou have uncommitted changes in your working tree. Please, commit them\nfirst and then run 'git rebase --continue' again.");
      return 1;
    }
    const env = state.readAuthor();
    if (env === null) {
      const sign = o.sign === null || o.sign === false ? "" : `-S${o.sign}`;
      ctx.error(`you have staged changes in your working tree\nIf these changes are meant to be squashed into the previous commit, run:\n\n  git commit --amend ${sign}\n\nIf they are meant to go into a new commit, run:\n\n  git commit ${sign}\n\nIn both cases, once you're done, continue with:\n\n  git rebase --continue\n`);
      return 1;
    }
    const status = await this.nested("continue", { edit: true, amend: amend !== null, allowEmptyMessage: false, file: state.path("message"), ...(amend === null ? { env } : {}) });
    if (status !== 0) {
      ctx.error("could not commit staged changes.");
      return 1;
    }
    for (const f of ["MERGE_HEAD", "MERGE_MODE", "MERGE_MSG"]) removeFile(ctx.fs, repo.gitPath(f));
    if (melding) chain.forget();
    return null;
  }

  async skip(): Promise<number> {
    const { repo } = this;
    clearRerere(repo);
    resetHard(repo);
    for (const f of ["MERGE_HEAD", "MERGE_MODE", "MERGE_MSG"]) removeFile(repo.ctx.fs, repo.gitPath(f));
    return this.proceed(true);
  }

  /** Run another command of ours in the work tree. */
  async git(args: readonly BStr[], env: Record<string, BStr> = {}): Promise<number> {
    const { status } = await runGit(this.repo.ctx, args, { cwd: this.repo.workTree ?? this.repo.ctx.cwd, stdin: "inherit", stdout: "inherit", env });
    this.site.forget();
    return status;
  }
}

/** A commit without files or parents, to stand on until there is a real root. */
export function newRoot(repo: Repository): Oid {
  return createCommit(repo, { tree: repo.algo.emptyTree, parents: [], message: "", author: repo.ident("committer"), sign: false });
}
