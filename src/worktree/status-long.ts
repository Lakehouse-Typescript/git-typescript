import { describeTracking } from "../commit/tracking.js";
import { DIRTY_COMMITS, DIRTY_MODIFIED, DIRTY_UNTRACKED, type DiffPair, type DiffStatus } from "../diff/types.js";
import type { Repository } from "../repository.js";
import { detachedAt } from "../revision/detached.js";
import type { BStr } from "../util/bytes.js";
import { RESET } from "../util/color.js";
import { formatColumns } from "../util/column.js";
import { quotePath } from "../util/quote.js";
import type { StatusLook } from "./status-look.js";
import { shortBranch } from "./status-short.js";
import { rebaseHeading, stateBlocks } from "./status-state.js";

const CHANGES: Record<DiffStatus, string> = {
  A: "new file:", C: "copied:", D: "deleted:", M: "modified:", R: "renamed:", T: "typechange:", U: "unmerged:", X: "unknown:",
};
/** By the stages present: 1 base, 2 ours, 4 theirs. */
const CONFLICTS = ["", "both deleted:", "added by us:", "deleted by them:", "added by them:", "deleted by us:", "both added:", "both modified:"];

/** Like paint, but colors empty text too, as git does here. */
const tint = (color: BStr, s: BStr): BStr => (color === "" ? s : color + s + RESET);

/** Parts of the output that come from elsewhere. */
export interface LongExtras {
  /** Text of the summary for submodules whose change is staged, or not. */
  submoduleSummary(staged: boolean): BStr;
  /** The patches shown for -v. */
  patches(): void;
}

/** The default format of `git status`, also used in commit message templates. */
export class LongStatus {
  constructor(
    private readonly repo: Repository,
    private readonly look: StatusLook,
    private readonly extras: LongExtras,
  ) {}

  /** Something is ready to be committed. */
  get committable(): boolean {
    const { result, state } = this.look;
    return result.staged.length > 0 || (state.merging && result.unmerged.size === 0);
  }

  print(): void {
    const { look, repo } = this;
    if (look.showBranch) this.heading();
    for (const b of stateBlocks(repo, look)) {
      for (const l of b.lines) if (!l.hint || look.hints) this.line(l.text);
      if (b.bare) look.out.write("\n");
      else this.line("");
    }
    if (look.initial) {
      this.line("");
      this.line(look.committing ? "Initial commit" : "No commits yet");
      this.line("");
    }
    this.staged();
    this.unmerged();
    this.unstaged();
    if (look.submoduleSummary !== 0 && look.ignoreSubmodules !== "all") for (const staged of [true, false]) this.summary(staged);
    if (look.untracked !== "no") {
      this.others("Untracked files:", "add", look.result.untracked);
      this.others("Ignored files:", "add -f", look.result.ignored);
      this.slowness();
    } else if (this.committable) this.raw(`Untracked files not listed${look.hints ? " (use -u option to show untracked files)" : ""}`);
    if (look.verbose) this.extras.patches();
    if (!this.committable) {
      if (look.amend) this.raw("No changes");
      else if (!look.quiet) look.out.write(this.remark() + "\n");
    }
    if (look.showStash) {
      const n = repo.refs.reflog("refs/stash").length;
      if (n > 0) this.raw(`Your stash currently has ${n} ${n === 1 ? "entry" : "entries"}`);
    }
  }

  // ---- lines

  private lead(text: BStr): BStr {
    const { prefix } = this.look;
    if (prefix === null) return text;
    return text === "" || text.startsWith("\t") ? prefix + text : `${prefix} ${text}`;
  }
  private line(text: BStr): void {
    this.look.out.write(tint(this.look.colors.header, this.lead(text)) + "\n");
  }
  /** Without color. */
  private raw(text: BStr): void {
    this.look.out.write(this.lead(text) + "\n");
  }
  private hint(text: BStr): void {
    if (this.look.hints) this.line(`  (${text})`);
  }
  private item(color: BStr, text: BStr, note: BStr = ""): void {
    const { header } = this.look.colors;
    this.look.out.write(tint(header, this.lead("\t")) + tint(color, text) + (note === "" ? "" : tint(header, note)) + "\n");
  }
  private show(path: BStr): BStr {
    return quotePath(this.look.relative ? this.repo.relPath(path) : path, this.repo.config.bool("core.quotepath", true));
  }

  // ---- branch

  private heading(): void {
    const { look, repo } = this;
    const { colors } = look;
    const ref = repo.headRef();
    let what = "On branch ";
    let color = colors.header;
    let name: BStr = "";
    if (ref !== null) name = shortBranch(ref);
    else {
      color = colors.nobranch;
      const rebase = rebaseHeading(look.state);
      const d = rebase === null ? detachedAt(repo) : null;
      if (rebase !== null) {
        const at = rebase.lastIndexOf(" ") + 1;
        what = rebase.slice(0, at);
        name = rebase.slice(at);
      } else if (d) {
        what = d.at ? "HEAD detached at " : "HEAD detached from ";
        name = d.name;
      } else what = "Not currently on any branch.";
    }
    look.out.write(tint(colors.header, look.prefix === null ? "" : look.prefix + " ") + tint(color, what) + tint(colors.branch, name) + "\n");
    if (look.initial || !ref?.startsWith("refs/heads/")) return;
    const text = describeTracking(repo, name, { counts: look.aheadBehind, divergenceAdvice: look.advise });
    if (text === "") return;
    for (const l of text.slice(0, -1).split("\n")) this.line(l);
    if (look.prefix === null) look.out.write("\n");
    else this.line("");
  }

  // ---- files

  private unstageHint(): void {
    const { look } = this;
    if (look.whence !== "commit") return;
    if (look.initial) this.hint('use "git rm --cached <file>..." to unstage');
    else if (look.amend) this.hint('use "git restore --source=HEAD^1 --staged <file>..." to unstage');
    else this.hint('use "git restore --staged <file>..." to unstage');
  }

  private change(color: BStr, p: DiffPair): void {
    const renamed = p.status === "R" || p.status === "C";
    const text = CHANGES[p.status].padEnd(12) + (renamed ? `${this.show(p.one.path)} -> ${this.show(p.two.path)}` : this.show(p.two.path));
    const { dirty } = p.two;
    const inside: string[] = [];
    if (dirty & DIRTY_COMMITS) inside.push("new commits");
    if (dirty & DIRTY_MODIFIED) inside.push("modified content");
    if (dirty & DIRTY_UNTRACKED) inside.push("untracked content");
    this.item(color, text, inside.length ? ` (${inside.join(", ")})` : "");
  }

  private staged(): void {
    const { result, colors } = this.look;
    if (result.staged.length === 0) return;
    this.line("Changes to be committed:");
    this.unstageHint();
    for (const p of sorted(result.staged)) this.change(colors.added, p);
    this.line("");
  }

  private unmerged(): void {
    const { result, colors } = this.look;
    if (result.unmerged.size === 0) return;
    this.line("Unmerged paths:");
    this.unstageHint();
    let deleted = false;
    let present = false;
    let both = false;
    for (const s of result.unmerged.values()) {
      if (s === 1) both = true;
      else if (s === 3 || s === 5) deleted = true;
      else present = true;
    }
    if (deleted || (both && present)) this.hint('use "git add/rm <file>..." as appropriate to mark resolution');
    else if (both) this.hint('use "git rm <file>..." to mark resolution');
    else this.hint('use "git add <file>..." to mark resolution');
    for (const [path, stages] of result.unmerged) this.item(colors.unmerged, CONFLICTS[stages]!.padEnd(17) + this.show(path));
    this.line("");
  }

  private unstaged(): void {
    const { result, colors } = this.look;
    if (result.unstaged.length === 0) return;
    this.line("Changes not staged for commit:");
    this.hint(`use "git ${result.unstaged.some((p) => p.status === "D") ? "add/rm" : "add"} <file>..." to update what will be committed`);
    this.hint('use "git restore <file>..." to discard changes in working directory');
    if (result.unstaged.some((p) => p.two.dirty & (DIRTY_MODIFIED | DIRTY_UNTRACKED))) this.hint("commit or discard the untracked or modified content in submodules");
    for (const p of sorted(result.unstaged)) this.change(colors.changed, p);
    this.line("");
  }

  private summary(staged: boolean): void {
    const text = this.extras.submoduleSummary(staged);
    if (text === "") return;
    this.raw(staged ? "Submodule changes to be committed:" : "Submodules changed but not updated:");
    this.raw("");
    for (const l of text.slice(0, -1).split("\n")) this.raw(l);
  }

  private others(title: string, how: string, paths: BStr[]): void {
    const { look, repo } = this;
    const { colors } = look;
    if (paths.length === 0) return;
    this.line(title);
    this.hint(`use "git ${how} <file>..." to include in what will be committed`);
    if (look.column?.enabled) {
      const indent = `${colors.header}${look.prefix === null ? "" : "#"}\t${colors.untracked}`;
      const nl = (colors.untracked === "" && colors.header === "" ? "" : RESET) + "\n";
      look.out.write(formatColumns(repo.ctx, paths.map((p) => this.show(p)), look.column, { indent, nl, padding: 1 }));
    } else for (const p of paths) this.item(colors.untracked, this.show(p));
    look.out.write(this.lead("") + "\n");
  }

  private slowness(): void {
    const { look, repo } = this;
    const faked = repo.ctx.env["GIT_TEST_UF_DELAY_WARNING"] !== undefined;
    const ms = faked ? 3250 : look.untrackedMs;
    if (ms <= 2000 || !repo.config.bool("advice.statusuoption", true)) return;
    const cached = (repo.config.boolOrInt("core.fsmonitor") ?? false) !== false && repo.config.get("core.untrackedcache") === "true";
    this.raw("");
    this.raw(`It took ${(ms / 1000).toFixed(2)} seconds to enumerate untracked files${cached ? "," : "."}`);
    if (cached) this.raw("but the results were cached, and subsequent runs may be faster.");
    this.raw("See 'git help status' for information on how to improve this.");
    this.raw("");
  }

  // ---- ending

  private remark(): BStr {
    const { look } = this;
    const { result, hints } = look;
    const remark = (text: string, hint: string): string => (hints ? `${text} (${hint})` : text);
    if (result.unstaged.length || result.unmerged.size) return remark("no changes added to commit", 'use "git add" and/or "git commit -a"');
    if (result.untracked.length) return remark("nothing added to commit but untracked files present", 'use "git add" to track');
    if (look.initial) return remark("nothing to commit", 'create/copy files and use "git add" to track');
    if (look.untracked === "no") return remark("nothing to commit", "use -u to show untracked files");
    return "nothing to commit, working tree clean";
  }
}

function sorted(pairs: DiffPair[]): DiffPair[] {
  return [...pairs].sort((a, b) => (a.two.path < b.two.path ? -1 : a.two.path > b.two.path ? 1 : 0));
}
