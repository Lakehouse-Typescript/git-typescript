import { badVariable, missingValue } from "../config/config.js";
import type { Repository } from "../repository.js";
import { NotesSelection } from "../notes.js";
import type { BStr } from "../util/bytes.js";
import { badDateFormat, parseDateMode, type DateMode } from "../util/date.js";
import { fatal } from "../util/errors.js";
import { asksForNotes, parsePretty, type PrettyFormat } from "./pretty.js";

/** How merges are compared with their parents; null when nothing was asked for. */
export type MergeDiff = "off" | "separate" | "first-parent" | "combined" | "dense" | "remerge";

/** Value of `--name=value` or `--name value`; null when `args[i]` is another option. */
export function optionValue(args: readonly BStr[], i: number, name: string): { value: BStr; last: number } | null {
  const a = args[i]!;
  if (a === name) {
    if (i + 1 >= args.length) throw fatal(`Option '${name}' requires a value`, "INVALID_ARGUMENT");
    return { value: args[i + 1]!, last: i + 1 };
  }
  return a.startsWith(name + "=") ? { value: a.slice(name.length + 1), last: i } : null;
}

export function wholeNumber(v: BStr, what = "an integer"): number {
  const n = /^\s*[-+]?\d+$/.test(v) ? Number(v) : NaN;
  if (Number.isNaN(n) || (what === "an integer" && (n | 0) !== n)) throw fatal(`'${v}': not ${what}`, "INVALID_ARGUMENT");
  return n;
}

/** Options that decide how commits look, shared by everything that prints them. */
export class LogOptions {
  format: PrettyFormat | null = null;
  /** Some --pretty or --format was given. */
  formatGiven = false;
  date: DateMode | null = null;
  dateGiven = false;
  /** Digits of ids; undefined for the default, null for full ids. */
  abbrev: number | null | undefined = undefined;
  abbrevCommit = false;
  /** --abbrev-commit or its opposite was given. */
  abbrevCommitGiven = false;
  encoding: BStr | undefined = undefined;
  expandTabs: number | undefined = undefined;
  readonly notes = new NotesSelection();
  /** --show-notes-by-default */
  notesByDefault = false;
  showSignature = false;
  logSize = false;
  /** Text between commits that are not parent and child. */
  linearBreak: BStr | null = null;
  graph = false;
  graphLaneLimit = 0;
  graphIndent: boolean | null = null;
  encodeEmailHeaders: boolean | null = null;
  mergeDiff: MergeDiff | null = null;
  /** Asking for merges one by one also keeps those that a path limit would drop. */
  wholeHistory = false;
  /** Patches that the merge option turns on when no other option does. */
  mergePatch: "none" | "merges" | "all" = "none";
  combinedAllPaths = false;
  /** Print commits without changes too. */
  always = false;
  noCommitId = false;
  fullDiff = false;
  recursive = false;
  showTrees = false;
  root = false;
  verbose = false;

  constructor(readonly repo: Repository) {}

  /** Handle `args[i]`. Returns the index of the last argument used, or -1. */
  tryOption(args: readonly BStr[], i: number): number {
    const a = args[i]!;
    const eq = a.indexOf("=");
    const name = eq < 0 ? a : a.slice(0, eq);
    const given = eq < 0 ? null : a.slice(eq + 1);
    if (given === null && this.plain(a)) return i;
    switch (name) {
      case "--pretty":
        this.setFormat(given ?? "medium");
        return i;
      case "--format":
        if (given === null) return -1;
        this.setFormat(given === "" ? "tformat:" : given);
        return i;
      case "--expand-tabs":
        this.expandTabs = given === null ? 8 : nonNegative(given);
        return i;
      case "--notes":
      case "--show-notes":
        if (given === null) this.notes.addStandard();
        else {
          if (name === "--show-notes") this.notes.standard ??= true;
          this.notes.add(given);
        }
        return i;
      case "--show-linear-break":
        this.linearBreak = given ?? "                    ..........";
        return i;
      case "--graph-lane-limit":
        if (given === null) return -1;
        this.graphLaneLimit = Math.max(0, wholeNumber(given));
        return i;
      case "--abbrev":
        if (given === null) this.abbrev = undefined;
        else {
          // Whatever follows the digits is ignored, and a negative number is a very large one.
          const n = Number.parseInt(given, 10) || 0;
          const { hexsz } = this.repo.algo;
          this.abbrev = n < 0 ? hexsz : Math.max(4, Math.min(n, hexsz));
        }
        return i;
      case "--date": {
        const v = optionValue(args, i, name)!;
        this.setDate(v.value);
        return v.last;
      }
      case "--encoding": {
        const v = optionValue(args, i, name)!;
        this.encoding = v.value.toLowerCase() === "none" ? "" : v.value;
        return v.last;
      }
      case "--diff-merges": {
        const v = optionValue(args, i, name)!;
        this.setMergeDiff(mergeDiffFor(this.repo, v.value, name), v.value === "off" || v.value === "none" ? "none" : "merges");
        return v.last;
      }
    }
    return -1;
  }

  private plain(a: BStr): boolean {
    switch (a) {
      case "-v": this.verbose = true; break;
      case "--oneline":
        this.setFormat("oneline");
        this.abbrevCommit = true;
        break;
      case "--no-expand-tabs": this.expandTabs = 0; break;
      case "--abbrev-commit":
      case "--no-abbrev-commit":
        this.abbrevCommit = a === "--abbrev-commit";
        this.abbrevCommitGiven = true;
        break;
      case "--no-abbrev": this.abbrev = null; break;
      case "--relative-date":
        this.date = { type: "relative", local: false };
        this.dateGiven = true;
        break;
      case "--no-notes": this.notes.clear(); break;
      case "--standard-notes": this.notes.wantStandard(true); break;
      case "--no-standard-notes": this.notes.wantStandard(false); break;
      case "--show-notes-by-default": this.notesByDefault = true; break;
      case "--show-signature": this.showSignature = true; break;
      case "--no-show-signature": this.showSignature = false; break;
      case "--log-size": this.logSize = true; break;
      case "--graph": this.graph = true; break;
      case "--no-graph": this.graph = false; break;
      case "--graph-indent": this.graphIndent = true; break;
      case "--no-graph-indent": this.graphIndent = false; break;
      case "--encode-email-headers": this.encodeEmailHeaders = true; break;
      case "--no-encode-email-headers": this.encodeEmailHeaders = false; break;
      case "-m": this.setMergeDiff(mergeDiffFor(this.repo, "on", a), "none"); break;
      case "-c": this.setMergeDiff("combined", "all"); break;
      case "--cc": this.setMergeDiff("dense", "all"); break;
      case "--dd": this.setMergeDiff("first-parent", "all"); break;
      case "--remerge-diff": this.setMergeDiff("remerge", "all"); break;
      case "--no-diff-merges": this.setMergeDiff("off", "none"); break;
      case "--combined-all-paths": this.combinedAllPaths = true; break;
      case "--always": this.always = true; break;
      case "--no-commit-id": this.noCommitId = true; break;
      case "--full-diff": this.fullDiff = true; break;
      case "--root": this.root = true; break;
      case "-r": this.recursive = true; break;
      case "-t": this.recursive = this.showTrees = true; break;
      default: return false;
    }
    return true;
  }
  private setMergeDiff(d: MergeDiff, patch: LogOptions["mergePatch"]): void {
    this.mergeDiff = d;
    this.mergePatch = patch;
    if (d === "separate" || d === "first-parent" || d === "remerge") this.wholeHistory = true;
  }

  /** Whether to read notes when no option says so. */
  usesNotes(byDefault: boolean): boolean {
    const inFormat = this.format !== null && asksForNotes(this.format);
    return this.notes.show ?? ((byDefault && !this.formatGiven) || this.notesByDefault || inFormat);
  }

  setFormat(spec: BStr): void {
    this.format = parsePretty(this.repo, spec);
    this.formatGiven = true;
  }
  setDate(v: BStr): void {
    this.date = parseDate(this.repo, v);
    this.dateGiven = true;
  }
}

function nonNegative(v: BStr): number {
  if (!/^\+?\d+$/.test(v)) throw fatal(`'${v}': not a non-negative integer`, "INVALID_ARGUMENT");
  return Number(v);
}

export function parseDate(repo: Repository, v: BStr): DateMode {
  const m = parseDateMode(v, repo.ctx.stdout.isTTY);
  if (!m) throw badDateFormat(v);
  return m;
}

const MERGE_NAMES: Record<string, MergeDiff> = {
  off: "off", none: "off", "1": "first-parent", "first-parent": "first-parent", separate: "separate",
  c: "combined", combined: "combined", cc: "dense", "dense-combined": "dense", r: "remerge", remerge: "remerge",
};

/** Refuse a setting that means nothing. */
export function checkMergeSetting(repo: Repository): void {
  const e = repo.config.entry("log.diffmerges");
  if (e?.value === null) throw missingValue(e);
  if (e && e.value !== "on" && e.value !== "m" && !Object.hasOwn(MERGE_NAMES, e.value)) throw badVariable(e);
}

/** The value of --diff-merges; "on" and "m" mean what log.diffMerges says. */
export function mergeDiffFor(repo: Repository, v: BStr, option: string): MergeDiff {
  if (v === "on" || v === "m") {
    const c = repo.config.get("log.diffmerges");
    return c === null || c === "on" || c === "m" ? "separate" : MERGE_NAMES[c]!;
  }
  const d = Object.hasOwn(MERGE_NAMES, v) ? MERGE_NAMES[v] : undefined;
  if (d === undefined) throw fatal(`invalid value for '${option}': '${v}'`, "INVALID_ARGUMENT");
  return d;
}
