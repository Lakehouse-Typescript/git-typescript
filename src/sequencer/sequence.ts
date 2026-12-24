import { runGit } from "../cli/nested.js";
import { commentPrefix } from "../commit/message.js";
import { clearOperationState, reflogAction } from "../commit/create.js";
import { autoMaintenance } from "../commit/maintenance.js";
import { DiffOptions } from "../diff/options.js";
import { stagedPaths } from "../merge/apply.js";
import { mergeAutostash } from "../merge/autostash.js";
import { leaveConflicts } from "../merge/rerere.js";
import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { RevisionQuery } from "../revision/rev-list.js";
import { adviceOn } from "../util/advice.js";
import type { BStr } from "../util/bytes.js";
import { fatal, strerror, type GitError, type GitErrorCode } from "../util/errors.js";
import { exists, readText, removeFile, removeTree, writeText } from "../util/fsutil.js";
import { commitNested } from "./commit.js";
import { namedCommit } from "./message.js";
import { loadOptions, saveOptions, type PickOptions } from "./options.js";
import { failed, Picker, refuseConflicts, refuseDirty, verbOf, type PickKind } from "./pick.js";
import { Site } from "./site.js";
import { formatItem, item, parseTodo, type TodoItem } from "./todo.js";

/** `git cherry-pick` and `git revert` of one or more commits, with what is left kept in .git/sequencer. */

export type ResumeMode = "continue" | "skip" | "abort" | "quit";

export class Sequence {
  private readonly site: Site;
  private readonly verb: "cherry-pick" | "revert";

  constructor(
    private readonly repo: Repository,
    private readonly kind: PickKind,
    private readonly o: PickOptions,
  ) {
    this.site = new Site(repo);
    this.verb = verbOf(kind);
  }

  // ---- state files

  private path(name: string): BStr {
    return this.repo.gitPath(`sequencer/${name}`);
  }
  private read(name: string): BStr | null {
    return exists(this.repo.ctx.fs, this.path(name)) ? readText(this.repo.ctx.fs, this.path(name)) : null;
  }
  private write(name: string, text: BStr): void {
    writeText(this.repo.ctx.fs, this.path(name), text);
  }
  private started(): boolean {
    return exists(this.repo.ctx.fs, this.path("todo"));
  }
  private forget(): void {
    removeTree(this.repo.ctx.fs, this.repo.gitPath("sequencer"));
  }
  private pending(): PickKind | null {
    const { refs } = this.repo;
    return refs.note("CHERRY_PICK_HEAD") ? "pick" : refs.note("REVERT_HEAD") ? "revert" : null;
  }
  private headOrNull(): Oid {
    return this.repo.head() ?? this.repo.algo.nullOid;
  }
  /** Note where HEAD is, to see later whether somebody else moved it. */
  private mark(): void {
    if (exists(this.repo.ctx.fs, this.repo.gitPath("sequencer"))) this.write("abort-safety", `${this.headOrNull()}\n`);
  }
  private moved(): boolean {
    return (this.read("abort-safety") ?? "").replace(/\s+$/, "") !== this.headOrNull();
  }
  private fail(message: BStr, code?: GitErrorCode): GitError {
    this.repo.ctx.error(message, code);
    return failed(this.verb);
  }

  private readTodo(): TodoItem[] {
    const { repo } = this;
    const { items, ok } = parseTodo(repo, this.read("todo") ?? "", { comment: commentPrefix(repo), done: true });
    if (!ok) throw this.fail(`unusable instruction sheet: '${repo.shownGitPath("sequencer/todo")}'`);
    if (items.length === 0) throw this.fail("no commits parsed.");
    if (items.some((t) => t.kind !== this.kind)) throw this.fail(this.kind === "pick" ? "cannot cherry-pick during a revert." : "cannot revert during a cherry-pick.");
    return items;
  }

  // ---- starting

  async start(args: readonly BStr[], usage: () => Error): Promise<number> {
    const { repo } = this;
    this.site.refresh(false);
    let strange = false;
    const q = new RevisionQuery(repo, { diff: new DiffOptions(repo), unknown: () => ((strange = true), 1) });
    q.noWalk = "unsorted";
    q.parse([...(args[0] === "-" ? ["@{-1}", ...args.slice(1)] : args), "--"]);
    if (strange) throw usage();
    // Pick the oldest commit of a range first.
    if (this.kind === "pick" && !q.noWalk) q.settings.reverse = !q.settings.reverse;
    for (const i of q.items) {
      const { type } = repo.odb.info(i.oid);
      if (repo.peelTo(i.oid, "commit") === null) throw this.fail(`${i.name}: can't cherry-pick a ${type}`);
    }
    const commits = [...q.walk()].map((c) => c.oid);
    if (commits.length === 0) throw this.fail("empty commit set passed");
    if (q.items.length === 1 && q.noWalk) {
      const status = await this.picker().pick(this.kind, commits[0]!);
      this.mark();
      return status ?? this.done();
    }
    const list = commits.map((oid) => item(this.kind, oid, namedCommit(repo, oid).subject));
    this.create();
    this.write("head", `${this.headOrNull()}\n`);
    saveOptions(repo, this.o);
    this.mark();
    this.forgetConflict();
    return this.run(list);
  }

  private create(): void {
    const { repo } = this;
    const todo = this.read("todo");
    if (todo !== null) {
      const verb = /^\s*(?:revert)\b/.test(todo) ? "revert" : "cherry-pick";
      repo.ctx.error(`${verb} is already in progress`, "IN_PROGRESS");
      const skip = this.pending() !== null && !this.moved() ? "--skip | " : "";
      if (adviceOn(repo.ctx, repo.config, "sequencerInUse")) repo.ctx.hint(`try "git ${verb} (--continue | ${skip}--abort | --quit)"`);
      throw failed(this.verb);
    }
    try {
      repo.ctx.fs.mkdir(repo.gitPath("sequencer"));
    } catch (e) {
      throw this.fail(`could not create sequencer directory '${repo.shownGitPath("sequencer")}': ${strerror(e)}`);
    }
  }

  private picker(): Picker {
    return new Picker(this.site, this.o, reflogAction(this.repo, this.verb));
  }

  private async run(list: readonly TodoItem[]): Promise<number> {
    const picker = this.picker();
    for (let i = 0; i < list.length; i++) {
      this.write("todo", list.slice(i).map((t) => `${t.line || formatItem(this.repo, t, { short: true })}\n`).join(""));
      const status = await picker.pick(this.kind, list[i]!.oid!);
      this.mark();
      if (status !== null) return status;
    }
    this.forget();
    return this.done();
  }
  private async done(): Promise<number> {
    await autoMaintenance(this.repo, false);
    return 0;
  }

  // ---- going on

  async resume(mode: ResumeMode): Promise<number> {
    switch (mode) {
      case "quit":
        clearOperationState(this.repo);
        mergeAutostash.setAside(this.repo);
        leaveConflicts(this.repo);
        this.forget();
        return 0;
      case "abort":
        return this.abort();
      case "skip":
        return this.skip();
      case "continue":
        return this.proceed();
    }
  }

  private async proceed(): Promise<number> {
    const { repo, site } = this;
    const sequence = this.started();
    if (!sequence && this.pending() === null) throw this.fail("no cherry-pick or revert in progress", "NOT_IN_PROGRESS");
    if (!sequence) return (await this.commit()) || this.done();
    loadOptions(repo, this.o);
    const list = this.readTodo();
    if (this.pending() !== null) {
      const status = await this.commit();
      if (status !== 0) return status;
    }
    site.refresh();
    const head = repo.head();
    if (site.ix.unmerged()) {
      refuseConflicts(repo, this.kind, "MERGE_CONFLICT");
      throw failed(this.verb);
    }
    if (stagedPaths(repo, site.ix, head === null ? repo.algo.emptyTree : repo.node(head).tree).length) {
      refuseDirty(repo, this.verb);
      throw failed(this.verb);
    }
    this.forgetConflict();
    return this.next(list);
  }

  /** What is noted about an earlier conflict does not hold for the commits to come. */
  private forgetConflict(): void {
    this.repo.refs.setNote("AUTO_MERGE", null);
    removeFile(this.repo.ctx.fs, this.repo.gitPath("MERGE_LABELS"));
  }

  private async next(list: readonly TodoItem[]): Promise<number> {
    this.mark();
    return this.run(list.slice(1));
  }

  /** Commit what the user resolved. */
  private async commit(): Promise<number> {
    const { o, repo } = this;
    const status = await commitNested(repo, { edit: o.edit ?? false, verify: true, cleanup: o.edit ? null : "strip", sign: o.sign });
    this.site.forget();
    return status;
  }

  private async reset(to: Oid | null): Promise<number> {
    const { repo } = this;
    const { status } = await runGit(repo.ctx, ["reset", "--merge", ...(to === null ? [] : [to])], { cwd: repo.workTree ?? repo.ctx.cwd, stdout: "inherit" });
    this.site.forget();
    return status;
  }

  private async skip(): Promise<number> {
    const { repo, verb } = this;
    const pending = this.pending();
    const sequence = this.started();
    if (pending !== this.kind) {
      if (pending !== null || !sequence) throw this.fail(`no ${verb} in progress`, "NOT_IN_PROGRESS");
      if (this.moved()) {
        repo.ctx.error("there is nothing to skip");
        if (adviceOn(repo.ctx, repo.config, "resolveConflict")) repo.ctx.hint(`have you committed already?\ntry "git ${verb} --continue"`);
        throw failed(verb);
      }
    }
    const head = repo.head();
    const status = await this.reset(head);
    if (status !== 0) throw this.fail("failed to skip the commit");
    if (!sequence) return this.done();
    if (head === null) throw fatal(`your current branch '${(repo.headRef() ?? "HEAD").replace(/^refs\/heads\//, "")}' does not have any commits yet`, "REVISION_NOT_FOUND");
    // The reset has ended the sequence when this was the last commit.
    if (!this.started()) return this.done();
    loadOptions(repo, this.o);
    return this.next(this.readTodo());
  }

  private async abort(): Promise<number> {
    const { repo } = this;
    const saved = this.read("head");
    if (saved === null) {
      const head = repo.head();
      if (this.pending() === null) throw this.fail("no cherry-pick or revert in progress", "NOT_IN_PROGRESS");
      if (head === null) throw this.fail("cannot abort from a branch yet to be born");
      return this.reset(head);
    }
    const name = repo.shownGitPath("sequencer/head");
    if (saved === "") throw this.fail(`cannot read '${name}': unexpected end of file`);
    const to = saved.replace(/\n$/, "");
    if (!/^[0-9a-f]+$/.test(to) || to.length !== repo.algo.hexsz) throw this.fail(`stored pre-cherry-pick HEAD file '${name}' is corrupt`);
    if (to === repo.algo.nullOid) throw this.fail("cannot abort from a branch yet to be born");
    if (this.moved()) repo.ctx.warning("You seem to have moved HEAD. Not rewinding, check your HEAD!");
    else if ((await this.reset(to)) !== 0) throw failed(this.verb);
    this.forget();
    return 0;
  }
}
