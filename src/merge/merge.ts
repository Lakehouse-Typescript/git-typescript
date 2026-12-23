import { createCommit, commitHook, clearOperationState, mergeTagHeaders, reflogAction } from "../commit/create.js";
import { EditorError, launchEditor } from "../commit/editor.js";
import { autoMaintenance } from "../commit/maintenance.js";
import { cleanupMessage, commentLines, commentPrefix, scissorsNotice, type Cleanup } from "../commit/message.js";
import { checkCommitSignature, meetsTrust, minTrustLevel } from "../commit/signature.js";
import { signOff } from "../commit/signoff.js";
import { TrailerConfig } from "../commit/trailers.js";
import { diffFiles, diffTrees } from "../diff/compare.js";
import { diffcore } from "../diff/diffcore.js";
import { DiffOptions } from "../diff/options.js";
import { showDiff } from "../diff/output.js";
import type { Index } from "../index/index.js";
import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { mergeBases, octopusBases, reduceHeads, walkCommits } from "../revision/graph.js";
import { mergeMessage } from "../revision/merge-message.js";
import { revisions } from "../revision/parse.js";
import { PrettyPrinter } from "../revision/pretty.js";
import { bin, type BStr } from "../util/bytes.js";
import { advise } from "../util/advice.js";
import { fatal } from "../util/errors.js";
import { readText, writeText } from "../util/fsutil.js";
import type { SmudgeMeta } from "../worktree/convert.js";
import { reportFailures, unpackTrees } from "../worktree/unpack.js";
import { WorkTree } from "../worktree/worktree.js";
import { refuseStaged, stagedPaths } from "./apply.js";
import { mergeAutostash } from "./autostash.js";
import { isStrategy, unknownStrategy } from "./custom.js";
import type { MergeSource } from "./heads.js";
import { runRerere } from "./rerere.js";
import { Snapshot } from "./snapshot.js";
import { conflictNote, writeMergeMessage, writeMergeState } from "./state.js";
import { isTreeMerge, STRATEGIES, type StrategyInput } from "./strategies.js";

/** What `git merge` is told by options and configuration. */
export class MergeRequest {
  stat: "full" | "compact" | null = "full";
  /** Commits to list in the message, 0 for none. */
  log = 0;
  squash = false;
  commit = true;
  edit = false;
  cleanup: Cleanup = "whitespace";
  /** Separate the list of conflicts with a scissors line. */
  scissors = false;
  fastForward: "allow" | "never" | "only" = "allow";
  rerereAutoupdate: boolean | null = null;
  verifySignatures = false;
  strategies: BStr[] = [];
  strategyOptions: BStr[] = [];
  /** The user's own message. */
  message: BStr | null = null;
  into: BStr | null = null;
  /** Below 0 for --quiet. */
  verbosity = 0;
  unrelated = false;
  sign: BStr | false | undefined = undefined;
  autostash = false;
  overwriteIgnored = true;
  signOff = false;
  /** Run pre-merge-commit and commit-msg hooks. */
  verify = true;
}

const EDIT_HELP = "Please enter a commit message to explain why this merge is necessary,\nespecially if it merges an updated upstream into a topic branch.\n\n";

/** One merge into the current branch. */
export class Merge {
  private ix: Index;
  private wt: WorkTree;
  private message: BStr | null = null;
  /** Heads that add something. */
  private others: MergeSource[] = [];
  private bases: Oid[] = [];
  /** What the reflog says we do. */
  private action: BStr = "";

  constructor(
    private readonly repo: Repository,
    private readonly r: MergeRequest,
    private readonly sources: readonly MergeSource[],
  ) {
    this.ix = repo.readIndex();
    this.wt = new WorkTree(repo, () => this.ix);
  }

  private say(text: BStr): void {
    if (this.r.verbosity >= 0) this.repo.ctx.out(text);
  }

  // ---- an unborn branch

  /** Take over the other history as it is. */
  async start(): Promise<number> {
    const { repo, r, sources } = this;
    if (r.squash) throw fatal("Squash commit into empty head not supported yet");
    if (r.fastForward === "never") throw fatal("Non-fast-forward commit does not make sense into an empty head");
    const [source] = sources;
    if (!source || sources.length > 1) throw fatal("Can merge only exactly one commit into empty head");
    if (r.verifySignatures) this.verify(source);
    if (!this.moveTo(repo.algo.emptyTree, repo.node(source.commit).tree, null)) throw fatal("read-tree failed");
    repo.refs.update("HEAD", source.commit, null, { message: "initial pull" });
    return 0;
  }

  /** Two-way move of index and files. */
  private moveTo(from: Oid, to: Oid, command: string | null, origin: SmudgeMeta = {}): boolean {
    const { repo } = this;
    const lock = repo.lockIndex();
    try {
      const { ix, wt } = this.reload();
      wt.refresh(ix);
      const u = unpackTrees(repo, ix, wt, { trees: [from, to], merge: true, update: true, command: command ?? "merge", stopEarly: command === null, keepIgnored: !this.r.overwriteIgnored, origin });
      if (!u.ok) {
        reportFailures(repo, u.failures, command);
        return false;
      }
      ix.clearUndo();
      ix.writeTo(lock);
      return true;
    } finally {
      lock.rollback();
    }
  }
  private reload(): { ix: Index; wt: WorkTree } {
    const ix = this.repo.readIndex();
    this.ix = ix;
    this.wt = new WorkTree(this.repo, () => ix);
    return { ix, wt: this.wt };
  }

  private verify(s: MergeSource): void {
    const { repo } = this;
    const c = checkCommitSignature(repo, bin(repo.odb.read(s.commit, "commit").data));
    const id = revisions(repo).abbrev(s.commit);
    const trusted = meetsTrust(c, minTrustLevel(repo) ?? "marginal");
    if ((c.result === "G" || c.result === "U") && !trusted) throw fatal(`Commit ${id} has an untrusted GPG signature, allegedly by ${c.signer}.`);
    if (c.result === "B") throw fatal(`Commit ${id} has a bad GPG signature allegedly by ${c.signer}.`);
    if (c.result !== "G" && c.result !== "U") throw fatal(`Commit ${id} does not have a GPG signature.`);
    this.say(`Commit ${id} has a good GPG signature by ${c.signer}\n`);
  }

  // ---- the usual case

  async run(head: Oid): Promise<number> {
    const { repo, r, sources } = this;
    const { ctx } = repo;
    const { others, headNeeded } = this.reduce(head);
    this.others = others;
    if (r.verifySignatures && others.length) for (const s of sources) this.verify(s);
    for (const s of sources) ctx.env[`GITHEAD_${s.commit}`] = s.name;
    this.action = reflogAction(repo, `merge ${others.map((s) => s.name).join(" ")}`);
    ctx.env["GIT_REFLOG_ACTION"] = this.action;
    const names = others.length ? this.chooseStrategies() : [];
    if (names.some((n) => n === "ours" || n === "subtree") || (r.fastForward === "allow" && others.some((s) => s.strayTag))) r.fastForward = "never";
    repo.refs.update("ORIG_HEAD", head, undefined, { message: "", noDeref: true });
    const [first] = others;
    if (!first) return this.upToDate();
    this.bases = others.length === 1 ? mergeBases(repo, head, first.commit) : octopusBases(repo, [head, ...others.map((s) => s.commit)]);
    if (!this.bases.length) {
      if (!r.unrelated) throw fatal("refusing to merge unrelated histories");
    } else if (others.length === 1 && this.bases[0] === head) {
      if (r.fastForward !== "never") return this.fastForward(head, first);
    }
    if (r.fastForward === "only") {
      advise(ctx, repo.config, "diverging", "Diverging branches can't be fast-forwarded, you need to either:\n\n\tgit merge --no-ff\n\nor:\n\n\tgit rebase\n");
      throw fatal("Not possible to fast-forward, aborting.");
    }
    if (r.autostash) await mergeAutostash.create(repo);
    this.reload();
    const parents = [...(headNeeded || r.fastForward === "never" ? [head] : []), ...others.map((s) => s.commit)];
    if (others.length === 1 && this.bases.length === 1 && r.commit && names.every((n) => n === "resolve" || n === "octopus")) {
      const done = await this.trivial(head, first, parents);
      if (done !== null) return done;
    }
    return this.withStrategies(head, names, parents);
  }

  /** Drop heads that others contain. `headNeeded` is false when the others contain HEAD. */
  private reduce(head: Oid): { others: MergeSource[]; headNeeded: boolean } {
    const left = new Set(reduceHeads(this.repo, [head, ...this.sources.map((s) => s.commit)]));
    const others: MergeSource[] = [];
    for (const s of this.sources) if (s.commit !== head && left.delete(s.commit)) others.push(s);
    return { others, headNeeded: left.has(head) };
  }

  private chooseStrategies(): BStr[] {
    const { repo, r } = this;
    if (r.strategies.length) return r.strategies;
    const many = this.others.length > 1;
    const own = repo.config.get(many ? "pull.octopus" : "pull.twohead")?.split(" ").filter((s) => s !== "");
    for (const s of own ?? []) if (!isStrategy(repo.ctx, s)) throw unknownStrategy(repo.ctx, s);
    return own ?? [many ? "octopus" : "ort"];
  }

  private async upToDate(): Promise<number> {
    this.say(this.r.squash ? "Already up to date. (nothing to squash)\n" : "Already up to date.\n");
    return 0;
  }

  private async fastForward(head: Oid, to: MergeSource): Promise<number> {
    const { repo, r } = this;
    const revs = revisions(repo);
    this.say(`Updating ${revs.abbrev(head)}..${revs.abbrev(to.commit)}\n`);
    if (r.autostash) await mergeAutostash.create(repo);
    if (!this.moveTo(repo.node(head).tree, repo.node(to.commit).tree, "merge", { treeish: to.commit })) {
      await mergeAutostash.finish(repo);
      return 1;
    }
    this.say(`Fast-forward${r.message !== null ? " (no commit created; -m option ignored)" : ""}\n`);
    await this.finish(head, to.commit, "Fast-forward");
    return 0;
  }

  /** Merge without looking into files, when that is enough. */
  private async trivial(head: Oid, other: MergeSource, parents: readonly Oid[]): Promise<number | null> {
    const { repo } = this;
    const { ctx } = repo;
    const { ix, wt } = this;
    wt.refresh(ix);
    const staged = stagedPaths(repo, ix, repo.node(head).tree);
    if (staged.length) {
      refuseStaged(repo, staged);
      return 2;
    }
    ctx.out("Trying really trivial in-index merge...\n");
    const trees = [this.bases[0]!, head, other.commit].map((c) => repo.node(c).tree);
    const u = unpackTrees(repo, ix, wt, { trees, merge: true, update: true, trivialOnly: true, aggressive: true, stopEarly: true, command: "merge" });
    if (!u.ok) {
      reportFailures(repo, u.failures, null);
      ctx.out("Nope.\n");
      this.reload();
      return null;
    }
    ix.clearUndo();
    this.saveIndex();
    ctx.out("Wonderful.\n");
    const oid = await this.commit(parents);
    if (oid === null) return 1;
    this.say("In-index merge\n");
    await this.finish(head, oid, "In-index merge");
    clearOperationState(repo);
    return 0;
  }

  private saveIndex(): void {
    const lock = this.repo.lockIndex();
    try {
      this.ix.writeTo(lock);
    } finally {
      lock.rollback();
    }
  }

  // ---- strategies

  private async withStrategies(head: Oid, names: readonly BStr[], parents: readonly Oid[]): Promise<number> {
    const { repo, r } = this;
    const { ctx } = repo;
    let best: { name: BStr; score: number } | null = null;
    let last = "";
    const before = new Snapshot(repo);
    for (const name of names) {
      if (last !== "") {
        ctx.out("Rewinding the tree to pristine...\n");
        before.restore();
      }
      if (names.length > 1) ctx.out(`Trying merge strategy ${name}...\n`);
      last = name;
      const status = await this.attempt(name, head);
      if (status === 0) return this.conclude(head, name, parents);
      if (status !== 1) continue;
      const score = this.score();
      if (!best || score <= best.score) best = { name, score };
    }
    if (!best) {
      before.restore();
      ctx.err(names.length > 1 ? "No merge strategy handled the merge.\n" : `Merge with strategy ${names[0]} failed.\n`);
      await mergeAutostash.finish(repo);
      return 2;
    }
    if (best.name !== last) {
      ctx.out("Rewinding the tree to pristine...\n");
      before.restore();
      ctx.out(`Using the ${best.name} strategy to prepare resolving by hand.\n`);
      await this.attempt(best.name, head);
    }
    if (r.squash) await this.finish(head, null, "");
    else this.writeState();
    return this.suggestConflicts();
  }

  /** Run one strategy. Its status is that of the command `git merge-<name>`. */
  private async attempt(name: BStr, head: Oid): Promise<number> {
    const { repo, r, others, bases } = this;
    const { ctx } = repo;
    const builtin = STRATEGIES[name];
    if (builtin) {
      const { ix, wt } = this.reload();
      wt.refresh(ix);
      const input: StrategyInput = {
        repo, ix, wt, bases, head: { oid: head, name: "HEAD" },
        others: others.map((s) => ({ oid: s.commit, name: s.name })),
        options: r.strategyOptions,
      };
      const status = builtin(input);
      if (ix.changed && (status !== 2 || !isTreeMerge(name))) this.saveIndex();
      return status;
    }
    const run = ctx.run(
      [`git-merge-${name}`, ...r.strategyOptions.map((o) => `--${o}`), ...bases, "--", "HEAD", ...others.map((s) => s.commit)],
      { cwd: repo.workTree ?? ctx.cwd, stdin: "inherit", stdout: "inherit", stderr: "inherit" },
    );
    this.reload();
    return run.status;
  }

  /** How much is left to do by hand; less is better. */
  private score(): number {
    const { repo, ix, wt } = this;
    const o = new DiffOptions(repo);
    o.recursive = true;
    wt.refresh(ix);
    return diffFiles(repo, ix, wt, o).length + new Set(ix.entries.filter((e) => e.stage !== 0).map((e) => e.path)).size;
  }

  // ---- the outcome

  /** A strategy merged everything. */
  private async conclude(head: Oid, strategy: BStr, parents: readonly Oid[]): Promise<number> {
    const { repo, r } = this;
    if (r.squash || !r.commit) {
      if (r.squash) await this.finish(head, null, "");
      else this.writeState();
      repo.ctx.err("Automatic merge went well; stopped before committing as requested\n");
      this.remindAutostash();
      return 0;
    }
    const oid = await this.commit(parents);
    if (oid === null) return 1;
    const what = `Merge made by the '${strategy}' strategy.`;
    this.say(what + "\n");
    await this.finish(head, oid, what);
    clearOperationState(repo);
    return 0;
  }

  /** The message of the coming commit. */
  private text(): BStr {
    const { repo, r } = this;
    if (this.message === null) {
      const lines = this.others.map((s) => s.line).join("");
      this.message = r.message !== null && r.log === 0 ? r.message : mergeMessage(repo, lines, { message: r.message, log: r.log, into: r.into }).replace(/\n$/, "");
    }
    return this.message;
  }

  /** Leave everything for `git commit` to finish. */
  private writeState(): void {
    const heads = this.others.map((s) => s.named);
    writeMergeState(this.repo, { heads, noFastForward: this.r.fastForward === "never", message: this.text() + "\n" });
  }

  /** Commit the index as it is, asking hooks and the user first. Null when one of them stopped it. */
  private async commit(parents: readonly Oid[]): Promise<Oid | null> {
    const { repo, r } = this;
    const { ctx } = repo;
    const stop = (why?: BStr): null => {
      if (why !== undefined) ctx.error(why);
      ctx.err("Not committing merge; use 'git commit' to complete the merge.\n");
      this.writeState();
      return null;
    };
    const noEditor = !r.edit;
    const tree = this.reload().ix.writeTree();
    if (r.verify && repo.hasHook("pre-merge-commit") && !commitHook(repo, "pre-merge-commit", [], { noEditor })) return stop();
    if (r.signOff) this.message = signOff(this.text(), repo.ident("committer"), new TrailerConfig(repo.config, ctx));
    this.writeState();
    let draft = this.text();
    const prefix = commentPrefix(repo);
    if (r.edit) {
      const help = r.cleanup === "scissors" ? `${EDIT_HELP}An empty message aborts the commit.\n` : `${EDIT_HELP}Lines starting with '${prefix}' will be ignored, and an empty message aborts\nthe commit.\n`;
      draft += `${draft.endsWith("\n") ? "" : "\n"}${r.cleanup === "scissors" ? scissorsNotice(prefix) + `${prefix}\n` : ""}${commentLines(help, prefix)}`;
    }
    writeMergeMessage(repo, draft);
    const file = repo.shownGitPath("MERGE_MSG");
    if (!commitHook(repo, "prepare-commit-msg", [file, "merge"], { noEditor })) return stop();
    if (r.edit) {
      try {
        await launchEditor(repo, repo.gitPath("MERGE_MSG"));
      } catch (e) {
        if (!(e instanceof EditorError)) throw e;
        return stop(e.message);
      }
    }
    if (r.verify && !commitHook(repo, "commit-msg", [file], { noEditor })) return stop();
    const message = cleanupMessage(readText(ctx.fs, repo.gitPath("MERGE_MSG")) ?? "", r.cleanup, prefix);
    if (message === "") return stop("Empty commit message.");
    return createCommit(repo, { tree, parents, message, extra: mergeTagHeaders(repo, this.others.map((s) => s.named)), sign: r.sign });
  }

  /** Move the branch, or write the message for a squash, and tell what came in. `now` is null when there is no commit. */
  private async finish(head: Oid, now: Oid | null, what: BStr): Promise<void> {
    const { repo, r } = this;
    const { ctx } = repo;
    if (r.squash) {
      this.say("Squash commit -- not updating HEAD\n");
      writeText(ctx.fs, repo.gitPath("SQUASH_MSG"), this.squashMessage(head));
    } else if (r.message === "") this.say("No merge message -- not updating HEAD\n");
    else if (now !== null) {
      repo.refs.update("HEAD", now, head, { message: `${this.action}: ${what}` });
      await autoMaintenance(repo, r.verbosity < 0);
    }
    if (now !== null && r.stat !== null && r.verbosity >= 0) this.showStat(head, now);
    repo.hook("post-merge", [r.squash ? "1" : "0"]);
    if (now !== null) await mergeAutostash.finish(repo);
  }

  private squashMessage(head: Oid): BStr {
    const { repo } = this;
    const printer = new PrettyPrinter(repo, { kind: "medium" });
    let out = "Squashed commit of the following:\n";
    for (const c of walkCommits(repo, { include: this.others.map((s) => s.commit), exclude: [head] })) {
      if (c.parents.length > 1) continue;
      out += `\ncommit ${c.oid}\n${printer.print(c.oid)}`;
    }
    return out;
  }

  private showStat(from: Oid, to: Oid): void {
    const { repo, r } = this;
    const d = new DiffOptions(repo);
    d.loadUiConfig(repo.config);
    d.recursive = true;
    d.addFormat("stat");
    if (r.stat === "compact") d.compactSummary = true;
    else d.addFormat("summary");
    d.detectRename = "rename";
    d.finish();
    const pairs = diffcore(diffTrees(repo, repo.node(from).tree, repo.node(to).tree, d), d);
    showDiff(pairs, d, { out: repo.ctx.stdout });
  }

  private suggestConflicts(): number {
    const { repo, r } = this;
    const { ctx } = repo;
    const { ix } = this.reload();
    const file = repo.gitPath("MERGE_MSG");
    writeText(ctx.fs, file, (readText(ctx.fs, file) ?? "") + conflictNote(ix, r.scissors, commentPrefix(repo)));
    runRerere(repo, r.rerereAutoupdate);
    ctx.out("Automatic merge failed; fix conflicts and then commit the result.\n");
    this.remindAutostash();
    return 1;
  }
  private remindAutostash(): void {
    if (this.r.autostash) this.repo.ctx.out("When finished, apply stashed changes with `git stash pop`\n");
  }
}
