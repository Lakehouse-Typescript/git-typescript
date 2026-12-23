import type { Options } from "../cli/options.js";
import type { ConfigEntry } from "../config/config.js";
import { badVariable } from "../commit/message.js";
import { parseScore, submoduleIgnore, type SubmoduleIgnore } from "../diff/options.js";
import type { Index } from "../index/index.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { columnLayout } from "../util/column.js";
import { fatal } from "../util/errors.js";
import type { Output } from "../util/io.js";
import type { Pathspec } from "./pathspec.js";
import { plainColors, statusColors, statusHints, type StatusLook } from "./status-look.js";
import { commitReason, repoState, type StatusOptions, type StatusResult } from "./status.js";
import type { WorkTree } from "./worktree.js";

export type StatusFormat = "long" | "short" | "porcelain" | "v2";
export type UntrackedMode = "no" | "normal" | "all";

/** Options and configuration shared by `git status` and `git commit`. */
export class StatusSettings {
  /** null: not chosen on the command line. */
  format: StatusFormat | null = null;
  branch: boolean | null = null;
  aheadBehind: boolean | null = null;
  showStash = false;
  nul = false;
  verbose = 0;
  untracked: UntrackedMode = "normal";
  ignored: "no" | "traditional" | "matching" = "no";
  ignoreSubmodules: SubmoduleIgnore | null = null;
  relative = true;
  commentPrefix = false;
  submoduleSummary = 0;
  columns: BStr | null | undefined = undefined;
  renames: boolean | undefined = undefined;
  renameScore: number | undefined = undefined;

  /** Some format option was given, even if only to turn it off. */
  private formatGiven = false;

  constructor(readonly repo: Repository) {}

  /** Take the defaults from the configuration. */
  load(): void {
    const { repo } = this;
    const c = repo.config;
    const mode = c.entry("status.showuntrackedfiles");
    if (mode) this.untracked = configuredMode(repo, mode);
    this.relative = c.bool("status.relativepaths", true);
    this.commentPrefix = c.bool("status.displaycommentprefix", false);
    const sum = c.boolOrInt("status.submodulesummary");
    this.submoduleSummary = sum === true ? -1 : sum === false || sum === null ? 0 : sum;
  }

  // ---- options

  addUntracked(p: Options, spec = "u,untracked-files"): void {
    p.opt(spec, "mode", "show untracked files, optional modes: all, normal, no. (Default: all)", (v, off) => {
      if (off) this.untracked = "normal";
      else this.untracked = v === null ? "all" : parseMode(v);
    });
  }
  addPorcelain(p: Options, help: string): void {
    p.opt("porcelain", "version", help, (v, off) => {
      if (off || v === null || v === "v1" || v === "1") this.setFormat("porcelain", !off);
      else if (v === "v2" || v === "2") this.setFormat("v2", true);
      else throw fatal(`unsupported porcelain version '${v}'`);
    });
  }
  setFormat(f: StatusFormat, on: boolean): void {
    this.format = on ? f : null;
    this.formatGiven = true;
  }
  addIgnored(p: Options): void {
    p.opt("ignored", "mode", "show ignored files, optional modes: traditional, matching, no. (Default: traditional)", (v, off) => {
      if (off || v === "no") this.ignored = "no";
      else if (v === null || v === "traditional") this.ignored = "traditional";
      else if (v === "matching") this.ignored = "matching";
      else throw fatal(`Invalid ignored mode '${v}'`);
    });
  }
  addIgnoreSubmodules(p: Options): void {
    p.opt("ignore-submodules", "when", "ignore changes to submodules, optional when: all, dirty, untracked. (Default: all)", (v, off) => {
      this.ignoreSubmodules = off ? null : v === null ? "all" : submoduleIgnore(v, "--ignore-submodules");
    });
  }
  setScore(v: BStr | null): void {
    this.renames = true;
    if (v !== null) this.renameScore = parseScore(v) ?? 0;
  }

  // ---- results

  /** Which format to print, once options and configuration are settled. */
  resolveFormat(configured: StatusFormat): StatusFormat {
    if (this.nul) {
      if (this.format === null) this.format = "porcelain";
      else if (this.format === "long") throw fatal("options '--long' and '-z' cannot be used together");
    }
    return this.format ?? (this.formatGiven ? "long" : configured);
  }

  collectOptions(pathspec: Pathspec | null): StatusOptions {
    return {
      untracked: this.untracked,
      ignored: this.ignored,
      ignoreSubmodules: this.ignoreSubmodules,
      renames: this.renames,
      renameScore: this.renameScore,
      pathspec,
    };
  }

  /** What the printers need. */
  look(result: StatusResult, out: Output, o: Partial<StatusLook> = {}): StatusLook {
    const { repo } = this;
    return {
      out,
      colors: plainColors(),
      result,
      state: repoState(repo),
      prefix: null,
      hints: statusHints(repo),
      relative: this.relative,
      showBranch: true,
      showStash: this.showStash,
      aheadBehind: this.aheadBehind ?? repo.config.bool("status.aheadbehind", true),
      untracked: this.untracked,
      column: null,
      verbose: this.verbose,
      committing: false,
      advise: true,
      amend: false,
      initial: repo.head() === null,
      quiet: false,
      whence: commitReason(repo),
      submoduleSummary: this.submoduleSummary,
      ignoreSubmodules: this.ignoreSubmodules,
      untrackedMs: 0,
      ...o,
    };
  }
  colors(out: Output): StatusLook["colors"] {
    return statusColors(this.repo, out);
  }
  column(): StatusLook["column"] {
    return columnLayout(this.repo.ctx, this.repo, "status", this.columns);
  }
}

function parseMode(v: BStr): UntrackedMode {
  const m = modeOf(v);
  if (m === null) throw fatal(`Invalid untracked files mode '${v}'`);
  return m;
}
function modeOf(v: BStr): UntrackedMode | null {
  const l = v.toLowerCase();
  if (l === "no" || l === "normal" || l === "all") return l;
  if (l === "true" || l === "yes" || l === "on" || l === "1") return "normal";
  return l === "false" || l === "off" || l === "0" || l === "" ? "no" : null;
}
function configuredMode(repo: Repository, e: ConfigEntry): UntrackedMode {
  const m = modeOf(e.value ?? "true");
  if (m === null) {
    repo.ctx.error(`Invalid untracked files mode '${e.value}'`);
    throw badVariable(e);
  }
  return m;
}

/** Save what a refresh of the index found out, if nobody else holds the lock and the user allows it. */
export function saveRefreshed(repo: Repository, ix: Index, wt: WorkTree): void {
  if (!ix.existed || !repo.ctx.envBool("GIT_OPTIONAL_LOCKS", true)) return;
  if (!ix.changed && !ix.cacheChanged && !ix.entries.some((e) => wt.isRacy(ix, e))) return;
  writeIfPossible(ix);
}

export function writeIfPossible(ix: Index): void {
  try {
    ix.write();
  } catch {
    // It was only an optimization.
  }
}
