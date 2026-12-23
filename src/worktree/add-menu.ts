import { runGit } from "../cli/nested.js";
import { diffFiles, diffTreeIndex } from "../diff/compare.js";
import { DiffOptions } from "../diff/options.js";
import { diffStat, type FileStat } from "../diff/output.js";
import { makeEntry, type Index, type IndexEntry } from "../index/index.js";
import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { ExitError, GitError } from "../util/errors.js";
import { PROMPT_HELP_MANY, PROMPT_HELP_ONE, uniquePrefixes } from "./choose.js";
import { refreshIndex, selectPatches, type PatchOptions } from "./patch-select.js";
import { Pathspec } from "./pathspec.js";
import { ask, KeyReader, promptColors, type PromptColors } from "./prompt.js";
import { listUntracked } from "./untracked.js";
import { WorkTree } from "./worktree.js";

/** The menu of `add -i`. */

const COMMANDS = ["status", "update", "revert", "add untracked", "patch", "diff", "quit", "help"] as const;
type Command = (typeof COMMANDS)[number];

const HELP = `status        - show paths with changes
update        - add working tree state to the staged set of changes
revert        - revert staged set of changes back to the HEAD version
patch         - pick hunks and update selectively
diff          - view diff between HEAD and index
add untracked - add contents of untracked files to the staged set of changes
`;

/** A changed file; the counts are null where nothing changed. */
interface Row {
  path: BStr;
  staged: FileStat | null;
  unstaged: FileStat | null;
}

const count = (s: FileStat | null, none: string): string => (s === null ? none : s.binary ? "binary" : `+${s.added}/-${s.deleted}`);
const pathOf = ({ pair }: FileStat): BStr => (pair.status === "U" ? pair.one : pair.two).path;
const paths = (n: number): string => `${n} ${n === 1 ? "path" : "paths"}`;

export class AddMenu {
  private readonly c: PromptColors;
  private readonly keys: KeyReader;
  private readonly spec: Pathspec;

  constructor(
    private readonly repo: Repository,
    args: readonly BStr[],
    private readonly picks: PatchOptions,
  ) {
    this.c = promptColors(repo);
    picks.lines(repo);
    this.keys = new KeyReader(repo);
    this.spec = Pathspec.parse(repo, args, { preferFull: true }, () => new WorkTree(repo).converter().attributes);
  }

  private out(text: BStr): void {
    this.repo.ctx.out(text);
  }
  private in(color: keyof PromptColors, text: BStr): BStr {
    return this.c[color] + text + this.c.reset;
  }
  private huh(text: BStr): void {
    this.repo.ctx.err(this.in("error", `Huh (${text})?`) + "\n");
  }
  private help(text: BStr): void {
    this.out(text.replace(/.+/g, (l) => this.in("help", l)));
  }

  async run(): Promise<void> {
    refreshIndex(this.repo);
    this.status();
    for (;;) {
      const command = this.command();
      if (command === null || command === "quit") {
        this.out(command === null ? "\nBye.\n" : "Bye.\n");
        return;
      }
      await this.perform(command);
    }
  }

  private async perform(command: Command): Promise<void> {
    switch (command) {
      case "status":
        return this.status();
      case "update":
        return this.update();
      case "revert":
        return this.revert();
      case "add untracked":
        return this.addUntracked();
      case "patch":
        return this.patch();
      case "diff":
        return this.diff();
      default:
        return this.help(HELP);
    }
  }

  // ---- choosing

  private command(): Command | null {
    const prefixes = uniquePrefixes(COMMANDS);
    for (;;) {
      this.out(this.in("header", "*** Commands ***") + "\n");
      COMMANDS.forEach((name, i) => this.out(`  ${i + 1}: ${this.marked(name, prefixes[i]!)}${i % 4 === 3 ? "\n" : "\t"}`));
      const line = ask(this.repo.ctx, `${this.in("prompt", "What now")}> `);
      if (line === null) return null;
      if (line === "?") {
        this.help(PROMPT_HELP_ONE);
        continue;
      }
      const word = line.split(/[ \t\r,]+/).find((w) => w !== "")?.replace(/^-/, "");
      if (word === undefined) continue;
      const at = this.find(COMMANDS, word);
      if (at >= 0) return COMMANDS[at]!;
      this.huh(word);
    }
  }

  /** The item a number or the start of its name stands for; -1 when there is none. */
  private find(names: readonly BStr[], text: BStr): number {
    const m = /^(\d+)(?:-(\d+))?$/.exec(text);
    if (m) return m[2] !== undefined && m[2] !== m[1] ? -1 : names[Number(m[1]) - 1] === undefined ? -1 : Number(m[1]) - 1;
    const exact = names.indexOf(text);
    if (exact >= 0 || text === "") return exact;
    const all = names.filter((n) => n.startsWith(text));
    return all.length === 1 ? names.indexOf(all[0]!) : -1;
  }

  private marked(name: BStr, prefix: number): BStr {
    if (!prefix) return name;
    const start = name.slice(0, prefix);
    return (this.c.prompt === "" ? `[${start}]` : this.in("prompt", start)) + name.slice(prefix);
  }

  /** Let the user pick from a list, once or until an empty line. */
  private pick<T extends { path: BStr }>(prompt: BStr, items: readonly T[], show: (item: T, name: BStr) => BStr, once = false): T[] {
    if (!items.length) return [];
    const names = items.map((i) => i.path);
    const prefixes = uniquePrefixes(names);
    const chosen = names.map(() => false);
    for (;;) {
      this.table(items, (item, i) => show(item, this.marked(names[i]!, prefixes[i]!)), chosen);
      const line = ask(this.repo.ctx, `${this.in("prompt", prompt)}>> `);
      if (line === null) this.out("\n");
      if (!line) break;
      if (line === "?") {
        this.help(PROMPT_HELP_MANY);
        continue;
      }
      this.choose(line, names, chosen);
      if (once || /^\*([ \t\r,]|$)/.test(line)) break;
    }
    return items.filter((_, i) => chosen[i]);
  }

  /** Apply one line such as "1 3-5,-4 foo *" to a selection. */
  private choose(line: BStr, names: readonly BStr[], chosen: boolean[]): void {
    for (const word of line.split(/[ \t\r,]+/)) {
      if (word === "") continue;
      const on = word[0] !== "-";
      const text = on ? word : word.slice(1);
      const range = /^(\d+)-(\d*)$/.exec(text);
      if (text === "*") chosen.fill(on);
      else if (range) chosen.fill(on, Math.max(Number(range[1]), 1) - 1, range[2] === "" ? names.length : Number(range[2]));
      else {
        const at = this.find(names, text);
        if (at < 0) this.huh(text);
        else chosen[at] = on;
      }
    }
  }

  // ---- lists

  private table<T>(items: readonly T[], show: (item: T, i: number) => BStr, chosen: readonly boolean[]): void {
    if (!items.length) return;
    this.out(this.in("header", `${"staged".padStart(17)} ${"unstaged".padStart(12)} path`) + "\n");
    this.out(items.map((item, i) => `${chosen[i] ? "*" : " "}${String(i + 1).padStart(2)}: ${show(item, i)}\n`).join(""));
  }

  private readonly row = (r: Row, name: BStr): BStr => `${count(r.staged, "unchanged").padStart(12)} ${count(r.unstaged, "nothing").padStart(12)} ${name}`;

  private rows(): Row[] {
    const { repo } = this;
    const ix = repo.readIndex();
    const wt = new WorkTree(repo, () => ix);
    const rows = new Map<BStr, Row>();
    const row = (path: BStr): Row => {
      let r = rows.get(path);
      if (!r) rows.set(path, (r = { path, staged: null, unstaged: null }));
      return r;
    };
    const options = (): DiffOptions => {
      const d = new DiffOptions(repo);
      d.loadBasicConfig(repo.config);
      d.recursive = true;
      d.ignoreSubmodules = "dirty";
      d.itaInvisible = false;
      d.pathspec = this.spec;
      d.finish();
      return d;
    };
    const d = options();
    for (const s of diffStat(diffTreeIndex(repo, this.head(), ix, null, d, { cached: true }), d)) row(pathOf(s)).staged = s;
    const w = options();
    for (const s of diffStat(diffFiles(repo, ix, wt, w), w, { wt })) row(pathOf(s)).unstaged = s;
    return [...rows.values()].sort((a, b) => (a.path < b.path ? -1 : 1));
  }

  private head(): Oid | null {
    const { repo } = this;
    const head = repo.head();
    return head === null ? null : repo.node(head).tree;
  }

  // ---- commands

  private status(): void {
    this.table(this.rows(), (r) => this.row(r, r.path), []);
    this.out("\n");
  }

  /** Change the index; what goes wrong is only reported. */
  private change(work: (ix: Index) => void): boolean {
    const { repo } = this;
    try {
      using lock = repo.lockIndex();
      const ix = repo.readIndex();
      work(ix);
      ix.writeTo(lock);
      return true;
    } catch (e) {
      if (!(e instanceof GitError)) throw e;
      repo.ctx.error(e.message);
      return false;
    }
  }

  private update(): void {
    const rows = this.rows().filter((r) => r.unstaged !== null);
    this.stage(this.pick("Update", rows, this.row), "updated");
  }

  private stage(items: readonly { path: BStr }[], done: string): void {
    if (items.length && this.change((ix) => this.stageFiles(ix, items.map((i) => i.path)))) this.out(`${done} ${paths(items.length)}\n`);
    this.out("\n");
  }

  private stageFiles(ix: Index, list: readonly BStr[]): void {
    const wt = new WorkTree(this.repo, () => ix);
    for (const p of list) {
      const path = p.replace(/\/$/, "");
      const st = wt.lstat(path);
      if (!st) {
        ix.remove(path);
        continue;
      }
      try {
        if (path !== p) wt.addableHead(path, p);
        ix.add(wt.entryFor(ix, path, st));
      } catch (e) {
        if (!(e instanceof GitError) || e.code === "FATAL") throw e;
        this.repo.ctx.error(e.message);
        this.repo.ctx.error(`unable to index file '${p}'`);
        throw new GitError(e.code, `could not stage '${p}'`);
      }
    }
  }

  private revert(): void {
    const { repo } = this;
    const list = this.pick("Revert", this.rows().filter((r) => r.staged !== null), this.row).map((r) => r.path);
    const head = this.head();
    const old: IndexEntry[] = [];
    const gone: BStr[] = [];
    for (const p of list) {
      const e = head === null ? null : repo.treeEntry(head, p);
      if (e) old.push(makeEntry(p, e.mode, e.oid));
      else gone.push(p);
    }
    const done = list.length > 0 && this.change((ix) => {
      ix.removeMany(gone);
      ix.addMany(old);
    });
    if (done) this.out(`${gone.map((p) => `note: ${p} is untracked now.\n`).join("")}reverted ${paths(list.length)}\n`);
    this.out("\n");
  }

  private addUntracked(): void {
    const { repo } = this;
    const files = listUntracked(repo, repo.readIndex(), { pathspec: this.spec }).untracked.map((path) => ({ path }));
    if (files.length) return this.stage(this.pick("Add untracked", files, (_, name) => name), "added");
    this.out("No untracked files.\n\n");
  }

  private async patch(): Promise<void> {
    const { repo } = this;
    const unmerged = new Set(repo.readIndex().rows.filter((e) => e.stage !== 0).map((e) => e.path));
    const rows: Row[] = [];
    let binary = false;
    for (const r of this.rows()) {
      if (r.unstaged === null) continue;
      if (unmerged.has(r.path)) repo.ctx.err(this.in("error", `ignoring unmerged: ${r.path}`) + "\n");
      else if (r.unstaged.binary) binary = true;
      else rows.push(r);
    }
    if (!rows.length) {
      repo.ctx.err(binary ? "Only binary files changed.\n" : "No changes.\n");
      return;
    }
    const chosen = this.pick("Patch update", rows, this.row);
    if (!chosen.length) return;
    try {
      await selectPatches(repo, { verb: "Stage", where: "", change: "index", only: new Set(chosen.map((r) => r.path)) }, [], this.picks, this.keys);
    } catch (e) {
      if (!(e instanceof ExitError)) throw e;
    }
  }

  private async diff(): Promise<void> {
    const { repo } = this;
    const chosen = this.pick("Review diff", this.rows().filter((r) => r.staged !== null), this.row, true);
    if (chosen.length) {
      const from = this.head() ?? repo.algo.emptyTree;
      await runGit(repo.ctx, ["diff", "-p", "--cached", from, "--", ...chosen.map((r) => `:(top,literal)${r.path}`)], {
        env: { GIT_LITERAL_PATHSPECS: undefined, GIT_ICASE_PATHSPECS: undefined }, stdin: "inherit", stdout: "inherit",
      });
    }
    this.out("\n");
  }
}
