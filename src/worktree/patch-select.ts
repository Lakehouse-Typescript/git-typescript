import { Applier } from "../apply/engine.js";
import { applyArguments } from "../apply/arguments.js";
import type { Options } from "../cli/options.js";
import { showInPager } from "../cli/pager.js";
import { commentPrefix } from "../commit/message.js";
import { EditorError, runEditor } from "../commit/editor.js";
import { diffColors, type DiffColors } from "../diff/colors.js";
import { diffFiles, diffTreeIndex } from "../diff/compare.js";
import { algorithmName, DiffOptions } from "../diff/options.js";
import { prepareDiff, runDiff } from "../diff/run.js";
import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { bin, splitLines, unbin, type BStr } from "../util/bytes.js";
import { ExitError, fatal, GitError } from "../util/errors.js";
import { readText, writeText } from "../util/fsutil.js";
import { MemoryOutput } from "../util/io.js";
import type { LockFile } from "../util/lock.js";
import { posixRegExp, regexProblem } from "../util/regex.js";
import { canSplit, parseDiff, parsePlace, patchOf, placeText, recount, split, type FileChange, type Hunk, type Line } from "./hunks.js";
import { ask, KeyReader, promptColors, type PromptColors } from "./prompt.js";
import { reportRefresh } from "./stage.js";
import { WorkTree } from "./worktree.js";

/** Choosing hunks interactively, for `add -p`, `checkout -p`, `reset -p`, `stash -p` and `commit -p`. */

/** The options that go with --patch. */
export class PatchOptions {
  context: number | null = null;
  interHunk: number | null = null;
  autoAdvance = true;

  declareAdvance(o: Options): Options {
    return o.bool("auto-advance", "auto advance to the next file when selecting hunks interactively", (v) => (this.autoAdvance = v));
  }
  /** -1 stands for the usual number. */
  declareContext(o: Options): Options {
    const given = (v: number | null): number | null => (v === -1 ? null : v);
    return o
      .int("U,unified", "n", "generate diffs with <n> lines context", (v) => (this.context = given(v)), { noNeg: true })
      .int("inter-hunk-context", "n", "show context between diff hunks up to the specified number of lines", (v) => (this.interHunk = given(v)), { noNeg: true });
  }
  /** Lines around and between changes, if the options or the configuration say so. */
  lines({ config }: Repository): { context: number | null; interHunk: number | null } {
    const setting = (name: string): number | null => {
      const n = config.int(name.toLowerCase());
      if (n !== null && n < 0) throw fatal(`${name} cannot be negative`);
      return n;
    };
    const context = setting("diff.context");
    const interHunk = setting("diff.interHunkContext");
    return { context: this.context ?? context, interHunk: this.interHunk ?? interHunk };
  }
  /** Refuse them when nothing is selected by hunks. */
  check(patch: boolean, name = "--patch"): void {
    if (this.context !== null && this.context < 0) throw fatal("'--unified' cannot be negative");
    if (this.interHunk !== null && this.interHunk < 0) throw fatal("'--inter-hunk-context' cannot be negative");
    if (patch) return;
    if (this.context !== null) throw fatal(`the option '--unified' requires '${name}'`);
    if (this.interHunk !== null) throw fatal(`the option '--inter-hunk-context' requires '${name}'`);
    if (!this.autoAdvance) throw fatal(`the option '--no-auto-advance' requires '${name}'`);
  }
}

/** What is selected from and what for. */
export interface PatchTask {
  verb: "Stage" | "Stash" | "Unstage" | "Discard" | "Apply";
  /** What a chosen hunk goes to or away from, for the question. */
  where: "" | "index" | "worktree" | "index and worktree";
  /** Compare with this tree instead of the index; null for one without files. */
  tree?: Oid | null;
  /** Compare the tree with the index instead of the files. */
  cached?: boolean;
  /** Show the way to the tree; else the way from it. */
  toTree?: boolean;
  /** Where chosen hunks are applied: without `toTree` backwards, unless they are staged or stashed. */
  change: "index" | "files" | "both";
  /** Leave out other files. */
  only?: Set<BStr>;
  /** Another index to compare with and to change. */
  indexFile?: BStr;
  /** Has nothing to do with the repository's own index. Hunks cannot be edited, and the question leaves out most keys. */
  apart?: boolean;
}

/** The task of `restore -p` and `checkout -p`; `tree` is null for the index. */
export function restoringTask(tree: Oid | null, isHead: boolean, staged: boolean, worktree: boolean): PatchTask {
  const change = staged && worktree ? "both" : staged ? "index" : "files";
  const where = change === "both" ? "index and worktree" : change === "index" ? "index" : "worktree";
  if (tree === null) return { verb: "Discard", where: "worktree", change: "files" };
  if (!isHead) return { verb: "Apply", where, tree, cached: change === "index", toTree: true, change };
  return change === "index" ? { verb: "Unstage", where: "", tree, cached: true, change } : { verb: "Discard", where, tree, change };
}

const GERUNDS = { Stage: "staging", Stash: "stashing", Unstage: "unstaging", Discard: "discarding", Apply: "applying" };

/** Let the user choose among the changes in `paths`, and apply what is chosen. */
export async function selectPatches(repo: Repository, task: PatchTask, paths: readonly BStr[], o: PatchOptions, keys = new KeyReader(repo)): Promise<void> {
  if (!task.cached) refreshIndex(repo);
  await new PatchSession(repo, task, o, keys).run(paths);
}

/** Look at the files again, unless somebody else is changing the index. */
export function refreshIndex(repo: Repository): void {
  let lock: LockFile;
  try {
    lock = repo.lockIndex();
  } catch (e) {
    if (e instanceof GitError && e.code === "LOCKED") return;
    throw e;
  }
  using _ = lock;
  const ix = repo.readIndex();
  reportRefresh(repo.ctx, ix, new WorkTree(repo, () => ix).refresh(ix), null);
  if (ix.changed) ix.writeTo(lock);
}

/** All of the changes, and what the user makes of them. */
class PatchSession {
  private readonly c: PromptColors;
  readonly diffOptions: DiffOptions;
  /** Whether the diff has colors, which is not up to the settings for questions. */
  private readonly colored: boolean;
  readonly colors: DiffColors;
  /** Chosen hunks go in backwards. */
  private readonly reverse: boolean;

  constructor(
    private readonly repo: Repository,
    readonly task: PatchTask,
    readonly o: PatchOptions,
    private readonly keys: KeyReader,
  ) {
    this.c = promptColors(repo);
    this.diffOptions = this.settings();
    this.colored = this.diffOptions.useColor(repo.ctx.stdout);
    this.colors = diffColors(repo.config, this.colored);
    this.reverse = task.tree !== undefined && !task.toTree && task.verb !== "Stash" ? true : task.verb === "Discard";
  }

  private settings(): DiffOptions {
    const { repo, o, task } = this;
    const { config } = repo;
    const d = new DiffOptions(repo);
    const { context, interHunk } = o.lines(repo);
    d.loadBasicConfig(config);
    d.loadColorConfig(config);
    d.context = context ?? d.context;
    d.interHunk = interHunk ?? d.interHunk;
    const algorithm = config.get("diff.algorithm");
    if (algorithm !== null) {
      const a = algorithmName(algorithm);
      if (a === null) {
        repo.ctx.error('option diff-algorithm accepts "myers", "minimal", "patience" and "histogram"');
        throw this.noDiff();
      }
      d.algorithm = a;
    }
    d.recursive = true;
    d.ignoreSubmodules = "dirty";
    d.reverse = task.toTree ?? false;
    if (task.apart) [d.srcPrefix, d.dstPrefix] = [d.dstPrefix, d.srcPrefix];
    d.addFormat("patch");
    return d;
  }

  private noDiff(): ExitError {
    this.repo.ctx.error("could not parse diff");
    return new ExitError(1);
  }

  async run(paths: readonly BStr[]): Promise<void> {
    const { ctx } = this.repo;
    const { files, binaries, conflicts } = await this.changes(paths);
    if (!files.length) {
      if (!conflicts) this.complain(binaries ? "Only binary files changed." : "No changes.");
      return;
    }
    const { autoAdvance } = this.o;
    for (let at = 0; ; ) {
      const step = await new FileSession(this, files[at]!, files.length).run();
      if (autoAdvance) this.apply(files[at]!);
      ctx.out("\n");
      if (step === "quit" || (autoAdvance && at === files.length - 1)) break;
      at = (at + (step === "back" ? files.length - 1 : 1)) % files.length;
    }
    if (!autoAdvance) for (const f of files) this.apply(f);
  }

  /** The differences, once plain and once as the user sees them. */
  private async changes(paths: readonly BStr[]): Promise<{ files: FileChange[]; binaries: number; conflicts: boolean }> {
    const { repo, task } = this;
    const { ctx } = repo;
    const ix = repo.readIndex(task.indexFile);
    const wt = repo.workTree === null ? null : new WorkTree(repo, () => ix);
    let conflicts = false;
    const unmerged = new Set(task.tree === undefined ? ix.rows.filter((e) => e.stage !== 0).map((e) => e.path) : []);
    const render = (color: "always" | "never"): BStr => {
      const d = this.diffOptions.clone();
      const out = new MemoryOutput();
      d.output = out;
      d.color = color;
      const cx = prepareDiff(repo, d, paths);
      const pairs = task.tree === undefined ? diffFiles(repo, ix, wt!, d) : diffTreeIndex(repo, task.tree, ix, task.cached ? null : wt, d, { cached: task.cached });
      conflicts ||= pairs.some((p) => p.status === "U");
      runDiff(pairs.filter((p) => p.status !== "U" && !unmerged.has(p.one.path) && (!task.only || task.only.has(p.one.path))), d, cx);
      return out.text();
    };
    const text = render("never");
    let shown = this.colored ? render("always") : text;
    const filter = this.colored ? repo.config.get("interactive.difffilter") : null;
    if (filter !== null) {
      const r = await ctx.run([filter], { shell: true, cwd: repo.workTree ?? ctx.cwd, stdin: unbin(shown) });
      if (r.error !== undefined) {
        ctx.cannotRun(filter, r.error);
        ctx.error(`failed to run '${filter}'`);
        throw new ExitError(1);
      }
      ctx.tellDeath(filter, r);
      shown = bin(r.stdout);
    }
    const parsed = parseDiff(text, shown);
    if (parsed) return { ...parsed, conflicts };
    ctx.error("mismatched output from interactive.diffFilter");
    ctx.hint("Your filter must maintain a one-to-one correspondence\nbetween its input and output lines.");
    throw new ExitError(1);
  }

  // ---- talking

  in(color: "header" | "prompt" | "help" | "error", text: BStr): BStr {
    return this.c[color] + text + this.c.reset;
  }
  out(text: BStr): void {
    this.repo.ctx.out(text);
  }
  complain(text: BStr): void {
    this.out(this.in("error", text) + "\n");
  }
  key(prompt: BStr): BStr | null {
    return this.keys.read(this.in("prompt", prompt));
  }
  line(prompt: BStr): BStr | null {
    return ask(this.repo.ctx, prompt);
  }
  /** Ask until there is an answer; the end of the input is a no. */
  agrees(question: BStr): boolean {
    for (;;) {
      const answer = this.key(question);
      if (answer === null || /^n/i.test(answer)) return false;
      if (/^y/i.test(answer)) return true;
    }
  }

  async page(text: BStr): Promise<void> {
    await showInPager(this.repo.ctx, this.repo.config, text);
  }

  question(h: Hunk, f: FileChange): BStr {
    const { verb, where } = this.task;
    const what = h.place && f.kind !== "addition" ? "this hunk" : f.kind === "change" ? "mode change" : f.kind;
    return `${verb} ${what}${this.toWhere(where)}`;
  }
  private toWhere(where: string): string {
    return where === "" ? "" : ` ${this.task.verb === "Apply" ? "to" : "from"} ${where}`;
  }

  help(): BStr {
    const verb = this.task.verb.toLowerCase();
    const where = this.toWhere(this.task.where);
    return `y - ${verb} this hunk${where}
n - do not ${verb} this hunk${where}
q - quit; do not ${verb} this hunk or any of the remaining ones
a - ${verb} this hunk and all later hunks in the file
d - do not ${verb} this hunk or any of the later hunks in the file
`;
  }

  /** Lines of a hunk as the user sees them. */
  shown(h: Hunk): BStr {
    const lines = h.lines.map((l) => l.shown).join("");
    if (!h.place) return lines;
    return (h.heading ?? this.colors.frag + placeText(h.place) + h.section.shown + "\n") + lines;
  }

  // ---- editing

  /** Let the user change a hunk. False when it stays as it is. */
  async edit(f: FileChange, h: Hunk): Promise<boolean> {
    const { repo, reverse } = this;
    const { ctx } = repo;
    const c = commentPrefix(repo);
    const file = repo.gitPath("addp-hunk-edit.diff");
    const [take, drop] = reverse ? ["+", "-"] : ["-", "+"];
    const guide = `---
To remove '${take}' lines, make them ' ' lines (context).
To remove '${drop}' lines, delete them.
Lines starting with ${c} will be removed.
If the patch applies cleanly, the edited hunk will immediately be marked for ${GERUNDS[this.task.verb]}.
If it does not apply cleanly, you will be given an opportunity to
edit again.  If all lines of the hunk are removed, then the edit is
aborted and the hunk is left unchanged.
`;
    const before = { ...h };
    for (;;) {
      const text = placeText(h.place!) + h.section.text + "\n" + h.lines.map((l) => l.text).join("");
      writeText(ctx.fs, file, `${c} Manual hunk edit mode -- see bottom for a quick guide.\n${text}${guide.replace(/^/gm, `${c} `).slice(0, -c.length - 1)}`);
      const edited = await this.editFile(file);
      if (edited !== null) {
        const lines = splitLines(edited).filter((l) => !l.startsWith(c));
        const changed = this.take(h, lines);
        if (changed === "nothing") return Object.assign(h, before), false;
        h.use = true;
        if (changed === "changed" && this.fits(f)) return true;
      }
      const again = this.agrees('Your edited hunk does not apply. Edit again (saying "no" discards!) [y/n]? ');
      Object.assign(h, before);
      if (!again) return false;
    }
  }

  private async editFile(file: BStr): Promise<BStr | null> {
    const { repo } = this;
    try {
      await runEditor(repo, file);
      return readText(repo.ctx.fs, file) ?? "";
    } catch (e) {
      if (!(e instanceof EditorError)) throw e;
      repo.ctx.error(e.message);
      repo.ctx.error(`could not edit '${repo.shownGitPath("addp-hunk-edit.diff")}': Success`);
      return null;
    }
  }

  private take(h: Hunk, lines: BStr[]): "changed" | "nothing" | "unclear" {
    let heading: ReturnType<typeof parsePlace> = { place: { old: { ...h.place!.old }, new: { ...h.place!.new } }, section: h.section.text };
    if (lines[0]?.startsWith("@@ ")) {
      heading = parsePlace(lines[0]);
      if (!heading) {
        this.repo.ctx.error(`could not parse hunk header '${lines[0].replace(/\n$/, "")}'`);
        this.repo.ctx.error("could not parse hunk header");
        return "unclear";
      }
      lines = lines.slice(1);
    }
    if (!lines.length) return "nothing";
    const { colors } = this;
    const paint = (text: BStr): Line => {
      const color = text[0] === "-" ? colors.old : text[0] === "+" ? colors.new : colors.context;
      return { text, shown: color + text.replace(/\r?\n$/, "") + colors.reset + (text.endsWith("\r\n") ? "\r\n" : "\n") };
    };
    const section: Line = { text: heading.section, shown: heading.section + colors.reset };
    Object.assign(h, { place: heading.place, heading: null, section, lines: lines.map(paint) });
    recount(h);
    return "changed";
  }

  /** Whether a file with an edited hunk can be applied, with all others that are not refused. */
  private fits(f: FileChange): boolean {
    const { change } = this.task;
    if (this.runApply(patchOf(f, this.reverse, (h) => h.use !== false)!, change === "index", true)) return true;
    this.repo.ctx.error("'git apply --cached' failed");
    return false;
  }

  // ---- applying

  private apply(f: FileChange): void {
    const { ctx } = this.repo;
    const { change } = this.task;
    const patch = patchOf(f, this.reverse, (h) => h.use === true);
    if (patch === null) return;
    if (change === "both") this.applyBoth(patch);
    else if (!this.runApply(patch, change === "index")) ctx.error("'git apply' failed");
    if (!this.task.apart) refreshIndex(this.repo);
  }

  private applyBoth(patch: BStr): void {
    const index = this.runApply(patch, true, true);
    const files = this.runApply(patch, false, true);
    if (index && files) {
      this.runApply(patch, true);
      this.runApply(patch, false);
    } else if (!index) {
      this.complain("The selected hunks do not apply to the index!");
      if (this.agrees("Apply them to the worktree anyway? ")) this.runApply(patch, false);
      else this.complain("Nothing was applied.\n");
    } else this.out(patch);
  }

  private runApply(patch: BStr, cached: boolean, check = false): boolean {
    const { repo } = this;
    const { options } = applyArguments(repo.ctx, repo.config, [...(cached ? ["--cached"] : []), ...(check ? ["--check"] : []), ...(this.reverse ? ["-R"] : [])]);
    options.prefix = "";
    if (cached) options.indexFile = this.task.indexFile ?? null;
    try {
      return new Applier(repo.ctx, repo, options, repo.config).run([{ name: "<stdin>", text: patch }]) === 0;
    } catch (e) {
      if (!(e instanceof GitError)) throw e;
      repo.ctx.report("fatal: ", e.message);
      return false;
    }
  }
}

/** Lines of the list of hunks shown at once. */
const PAGE = 20;

/** The questions about one file. */
class FileSession {
  private readonly hunks: Hunk[];
  private at = 0;

  constructor(
    private readonly s: PatchSession,
    private readonly f: FileChange,
    private readonly fileCount: number,
  ) {
    this.hunks = f.hunks;
  }

  private get auto(): boolean {
    return this.s.o.autoAdvance;
  }

  /** What to do next: leave everything, or see another file. */
  async run(): Promise<"quit" | "on" | "back"> {
    const { s, f, hunks } = this;
    let last: Hunk | null = null;
    s.out(f.header.map((l) => l.shown).join(""));
    for (;;) {
      const h = hunks[this.at]!;
      if (h !== last) s.out(s.shown(h));
      last = h;
      const others = hunks.length > 1;
      const undecided = this.next(1, true) !== null;
      const editable = h.place !== null && !s.task.apart;
      const printable = h.lines.length > 0;
      const keys = [
        ...(undecided ? ["k"] : []), ...(others ? ["K"] : []), ...(undecided ? ["j"] : []), ...(others ? ["J", "g", "/"] : []),
        ...(canSplit(h) ? ["s"] : []), ...(editable ? ["e"] : []), ...(this.auto || this.fileCount === 1 ? [] : [">", "<"]), ...(printable ? ["p", "P"] : []), "?",
      ];
      const was = h.use === null ? "" : ` (was: ${h.use ? "y" : "n"})`;
      const choice = s.task.apart ? ` [y,n,q,a,d${was},?]? ` : `${was} [${["y,n,q,a,d", ...keys].join(",")}]? `;
      const answer = s.key(`(${this.at + 1}/${hunks.length}) ${s.question(h, f)}${choice}`);
      if (answer === null) return "quit";
      if (answer === "") continue;
      const k = answer[0]!;
      if (answer.length > 1 && k !== "g" && k !== "/") {
        s.complain(`Only one letter is expected, got '${answer}'`);
        continue;
      }
      switch (k) {
        case "y": case "Y": case "n": case "N":
          h.use = /y/i.test(k);
          if (this.advance()) return "on";
          break;
        case "a": case "A": case "d": case "D":
          for (const x of hunks.slice(this.at)) x.use ??= /a/i.test(k);
          if (this.advance()) return "on";
          break;
        case "q": case "Q":
          return "quit";
        case "K": case "J":
          if (others) this.at = this.next(k === "J" ? 1 : -1, false)!;
          else s.complain("No other hunk");
          break;
        case "k": case "j":
          if (undecided) this.at = this.next(k === "j" ? 1 : -1, true)!;
          else s.complain("No other undecided hunk");
          break;
        case "g":
          if (others) this.goTo(answer.slice(1));
          else s.complain("No other hunks to goto");
          break;
        case "/":
          if (others) this.search(answer.slice(1));
          else s.complain("No other hunks to search");
          break;
        case "s":
          if (canSplit(h)) this.split(h);
          else s.complain("Sorry, cannot split this hunk");
          break;
        case "e":
          if (!editable) s.complain("Sorry, cannot edit this hunk");
          else if ((await s.edit(f, h)) && this.advance()) return "on";
          break;
        case "p":
          if (printable) last = null;
          break;
        case "P":
          if (printable) await s.page(s.shown(h));
          break;
        case "?":
          this.help(keys);
          break;
        case ">": case "<":
          if (!this.auto) {
            if (this.fileCount > 1) return k === ">" ? "on" : "back";
            s.complain(`No ${k === ">" ? "next" : "previous"} file`);
            break;
          }
        // fall through
        default:
          s.complain(`Unknown command '${k}' (use '?' for help)`);
      }
    }
  }

  /** The nearest other hunk in a direction, going round at the ends. */
  private next(step: 1 | -1, undecided: boolean): number | null {
    const n = this.hunks.length;
    for (let i = 1; i < n; i++) {
      const at = (this.at + step * i + n) % n;
      if (!undecided || this.hunks[at]!.use === null) return at;
    }
    return null;
  }

  /** Go to the next hunk that is not decided yet. True when the file is done. */
  private advance(): boolean {
    const at = this.hunks[this.at]!.use === null ? this.at : this.next(1, true);
    if (at === null && this.auto) return true;
    this.at = at ?? 0;
    return false;
  }

  private goTo(answer: BStr): void {
    const { s, hunks } = this;
    let from = Math.max(hunks[0]!.place ? 0 : 1, this.at - PAGE / 2);
    for (let line: BStr | null = answer; line === ""; ) {
      const to = Math.min(hunks.length, from + PAGE);
      for (; from < to; from++) s.out(this.summary(hunks[from]!, from));
      line = s.line(from < hunks.length ? "go to which hunk (<ret> to see more)? " : "go to which hunk? ");
      answer = line ?? "";
    }
    const m = /^[ \t]*([-+]?\d+)[ \t]*$/.exec(answer);
    if (!m) s.complain(`Invalid number: '${answer}'`);
    else if (Number(m[1]) < 1 || Number(m[1]) > hunks.length) s.complain(`Sorry, only ${hunks.length} hunk${hunks.length === 1 ? "" : "s"} available.`);
    else this.at = Number(m[1]) - 1;
  }

  private summary(h: Hunk, i: number): BStr {
    const mark = h.use === null ? " " : h.use ? "+" : "-";
    const place = h.place ? ` -${h.place.old.start},${h.place.old.count} +${h.place.new.start},${h.place.new.count}` : "";
    const change = h.lines.find((l) => l.text[0] !== " ")?.text.replace(/\n$/, "") ?? "";
    return `${mark}${String(i + 1).padStart(2)}: ${(place.padEnd(20) + change).slice(0, 80)}\n`;
  }

  private search(pattern: BStr): void {
    const { s, hunks } = this;
    if (pattern === "") {
      pattern = s.line("search for regex? ")?.replace(/^\//, "") ?? "";
      if (pattern === "") return;
    }
    const o = { extended: true, utf8: s.diffOptions.utf8 };
    const problem = regexProblem(pattern, o);
    if (problem !== null) return s.complain(`Malformed search regexp ${pattern}: ${problem}`);
    const re = posixRegExp(pattern, o);
    for (let i = 0; i < hunks.length; i++) {
      const at = (this.at + i) % hunks.length;
      const h = hunks[at]!;
      const text = (h.place ? placeText(h.place) + h.section.text + "\n" : "") + h.lines.map((l) => l.text).join("");
      if (re.test(text)) {
        this.at = at;
        return;
      }
    }
    s.complain("No hunk matches the given pattern");
  }

  private split(h: Hunk): void {
    const parts = split(h, this.s.colors.reset);
    this.hunks.splice(this.at, 1, ...parts);
    this.s.out(this.s.in("header", `Split into ${parts.length} hunks.`) + "\n");
  }

  private help(keys: readonly string[]): void {
    const { s, hunks } = this;
    s.out(s.in("help", s.help()));
    for (const [key, text] of HELP) if (keys.includes(key)) s.out(s.in("help", `${key} - ${text}`) + "\n");
    if (this.auto || hunks.some((h) => h.use === null)) return;
    const used = hunks.filter((h) => h.use).length;
    s.out(`HUNKS SUMMARY - Hunks: ${hunks.length}, USE: ${used}, SKIP: ${hunks.length - used}\n\n`);
  }
}

const HELP: [string, string][] = [
  ["j", "go to the next undecided hunk, roll over at the bottom"],
  ["J", "go to the next hunk, roll over at the bottom"],
  ["k", "go to the previous undecided hunk, roll over at the top"],
  ["K", "go to the previous hunk, roll over at the top"],
  ["g", "select a hunk to go to"],
  ["/", "search for a hunk matching the given regex"],
  ["s", "split the current hunk into smaller hunks"],
  ["e", "manually edit the current hunk"],
  ["p", "print the current hunk"],
  ["P", "print the current hunk using the pager"],
  [">", "go to the next file, roll over at the bottom"],
  ["<", "go to the previous file, roll over at the top"],
  ["?", "print help"],
];
