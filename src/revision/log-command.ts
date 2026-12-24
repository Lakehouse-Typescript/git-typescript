import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import { badVariable, missingValue, parseBool } from "../config/config.js";
import { LineLog } from "../diff/line-log.js";
import { DiffOptions } from "../diff/options.js";
import { diffStatus, warnRenameLimit, type ShowContext } from "../diff/output.js";
import { prepareDiff } from "../diff/run.js";
import { convertedBlob } from "../diff/textconv.js";
import type { DiffFormat } from "../diff/types.js";
import { mailmap } from "../mailmap.js";
import type { DisplayNotes } from "../notes.js";
import { parseTag } from "../objects/commit.js";
import type { Oid } from "../objects/hash.js";
import { MODE_FILE, parseTree } from "../objects/tree.js";
import type { Repository } from "../repository.js";
import { bin, type BStr } from "../util/bytes.js";
import type { DateMode } from "../util/date.js";
import { fatal } from "../util/errors.js";
import { Decorations, decorationFilter } from "./decorations.js";
import { FileFollower } from "./follow.js";
import type { MergeDiff } from "./log-options.js";
import { checkMergeSetting, parseDate } from "./log-options.js";
import { LogPrinter, withUpcoming, type LogDiff, type LogSetup } from "./log-print.js";
import { unwrapTags } from "./objects.js";
import { parsePretty } from "./pretty.js";
import type { RevisionItem } from "./ranges.js";
import { RevisionQuery, type RevisionOptions, type WalkedCommit } from "./rev-list.js";

/** What log, show and whatchanged have in common: options, settings and the printer they lead to. */

export interface LogDefaults {
  /** Revisions are shown one by one unless a range is given. */
  noWalk?: boolean;
  /** Changes to show when no option asks for some. */
  format?: "patch" | "raw";
  /** How merges are shown when no option says so. */
  merges: MergeDiff;
  /** List commits without changes. */
  always: boolean;
  /** Look at all of history, and at changes even if they are not shown. */
  full?: boolean;
  objects?: boolean;
  /** What short object names are likely to mean. */
  want?: RevisionOptions["want"];
  /** Obey log.follow. */
  follow?: boolean;
  unknown?: RevisionOptions["unknown"];
}

/** What can be limited to some lines. */
const LINE_FORMATS = new Set<DiffFormat>(["patch", "raw", "name-only", "name-status", "summary", "no-output"]);

type Decorate = "no" | "short" | "full" | "auto";

export class LogCommand {
  readonly repo: Repository;
  readonly diff: DiffOptions;
  readonly query: RevisionQuery;
  readonly context: ShowContext;
  readonly setup: LogSetup;
  private readonly lineArgs: BStr[] = [];
  private readonly lines: LineLog | null;
  private readonly notes: DisplayNotes | null;
  /** Whether the user insists on a command that is about to go. */
  stillUsed = false;
  private quiet = false;
  private source = false;
  private mailmap = true;
  private decorate: Decorate | null = null;
  private readonly include: BStr[] = [];
  private readonly exclude: BStr[] = [];
  private allRefs = false;
  /** Only merges are shown with their changes. */
  private mergesOnly = false;

  constructor(
    readonly c: Invocation,
    private readonly d: LogDefaults,
  ) {
    const repo = (this.repo = c.repo);
    const { config } = repo;
    this.mailmap = config.bool("log.mailmap", true);
    const diff = (this.diff = new DiffOptions(repo));
    diff.loadUiConfig(config);
    diff.extDiff = false;
    diff.abbrev = -1;
    this.followConfig();
    const rest = this.table().parse(c.args, { keepDashDash: true, keepUnknown: true, noHelp: false });
    this.query = new RevisionQuery(repo, {
      fallback: "HEAD",
      diff,
      noWalk: d.noWalk ?? false,
      objects: d.objects ?? false,
      own: (o) => {
        if (o === "--exclude-promisor-objects") throw fatal(`unrecognized argument: ${o}`, "INVALID_ARGUMENT");
        return false;
      },
      ...(d.unknown ? { unknown: d.unknown } : {}),
      ...(d.want ? { want: d.want } : {}),
    });
    this.applyConfig();
    if (this.lineArgs.length) this.query.settings.limited = true;
    if (d.full) this.query.settings.simplifyHistory = false;
    const { log } = this.query;
    // Counts as if it came before all options for changes.
    if (this.quiet) this.diff.addFormat("no-output");
    this.query.parse(rest);
    // Settings do not touch the raw format when it was asked for.
    const raw = log.formatGiven && log.format?.kind === "raw";
    if (!log.abbrevCommitGiven && !raw && config.bool("log.abbrevcommit", false)) log.abbrevCommit = true;
    c.page();
    this.notes = log.usesNotes(true) ? log.notes.open(repo) : null;
    const { notes } = this;
    if (notes) this.query.filter.notes = (oid) => notes.format(oid, true);
    if (this.mailmap) this.query.filter.mailmap = mailmap(repo);
    this.context = this.settleDiff();
    this.lines = this.lineArgs.length ? this.lineLog() : null;
    this.setup = this.printerSetup();
    this.query.decorations = this.setup.decorations;
  }

  private table(): Options {
    const usage = ["git log [<options>] [<revision-range>] [[--] <path>...]", "git show [<options>] <object>..."];
    return new Options(this.c.ctx, usage)
      .group()
      .bool("q,quiet", "suppress diff output", (v) => (this.quiet = v))
      .bool("source", "show source", (v) => (this.source = v))
      .bool("use-mailmap", "use mail map file", (v) => (this.mailmap = v))
      .bool("i-still-use-this", "<use this deprecated command>", (v) => (this.stillUsed = v), { hidden: true })
      .bool("mailmap", "alias of --use-mailmap", (v) => (this.mailmap = v), { aliasOf: "use-mailmap" })
      .flag("clear-decorations", "clear all previously-defined decoration filters", () => {
        this.include.length = this.exclude.length = 0;
        this.allRefs = true;
      })
      .str("decorate-refs", "pattern", "only decorate refs that match <pattern>", (v) => (v === null ? (this.include.length = 0) : this.include.push(v)))
      .str("decorate-refs-exclude", "pattern", "do not decorate refs that match <pattern>", (v) => (v === null ? (this.exclude.length = 0) : this.exclude.push(v)))
      .opt("decorate", "...", "decorate options", (v, off) => {
        const w = off ? "no" : v === null ? "short" : decorateStyle(v);
        if (w === null) throw fatal(`invalid --decorate option: ${v}`, "INVALID_ARGUMENT");
        this.decorate = w;
      })
      .call("L", "range:file", "trace the evolution of line range <start>,<end> or function :<funcname> in <file>", (v) => this.lineArgs.push(v), { noNeg: true });
  }

  private followConfig(): void {
    const e = this.repo.config.entry("log.follow");
    if (!e) return;
    const on = e.value === "merges" ? "merges" : parseBool(e.value);
    if (on === null) throw badVariable(e, `invalid value for 'log.follow': '${e.value}'`);
    if (this.d.follow) this.diff.follow = on === true ? "path" : on;
  }

  private applyConfig(): void {
    const { config } = this.repo;
    checkMergeSetting(this.repo);
    const { log } = this.query;
    log.showSignature = config.bool("log.showsignature", false);
    log.encodeEmailHeaders = config.bool("format.encodeemailheaders", true);
    config.int("format.filenamemaxlength");
    const format = config.entry("format.pretty");
    if (!format) return;
    if (format.value === null) throw missingValue(format);
    log.format = parsePretty(this.repo, format.value);
  }

  /** Only commits with certain changes are wanted. */
  private get selective(): boolean {
    const { diff } = this;
    return diff.picks || diff.filter !== null || diff.follow !== false;
  }

  private settleDiff(): ShowContext {
    const { diff, query, d } = this;
    const { log } = query;
    if (this.lineArgs.length && !diff.formats.size) diff.addFormat("patch");
    if (log.mergePatch !== "none" && !diff.formats.size) {
      this.mergesOnly = log.mergePatch === "merges" && !d.format && !diff.exitCode && !log.fullDiff && !this.selective;
      diff.addFormat("patch");
    }
    if (!diff.formats.size && d.format) diff.addFormat(d.format);
    diff.recursive = true;
    diff.rotateLoosely = true;
    if (log.showTrees) diff.showTrees = true;
    return prepareDiff(this.repo, diff, log.fullDiff ? [] : query.pathArgs);
  }

  private lineLog(): LineLog {
    const { diff, query, repo } = this;
    const { settings } = query;
    if (query.pathArgs.length) throw fatal("-L<range>:<file> cannot be used with pathspec", "INVALID_ARGUMENT");
    if (query.log.fullDiff || [...diff.formats].some((f) => !LINE_FORMATS.has(f))) throw fatal("-L does not yet support the requested diff format", "INVALID_ARGUMENT");
    const excluded = new Set(query.items.filter((it) => it.exclude).map((it) => it.oid));
    const [first, second] = query.items.filter((it) => !excluded.has(it.oid));
    if (!first) throw fatal("No commit specified?", "INVALID_ARGUMENT");
    if (second) throw fatal(`More than one commit to dig from: ${second.name} and ${first.name}?`, "INVALID_ARGUMENT");
    const start = repo.peelTo(first.oid, "commit");
    if (start === null) throw fatal(`Non commit ${first.name}?`, "INVALID_ARGUMENT");
    const log = new LineLog(repo, diff, this.context, { firstParent: settings.firstParent, alone: query.noWalk !== null });
    log.start(start, this.lineArgs);
    if (settings.sort === "none") settings.sort = "topo";
    query.extraHooks.trace = (c) => log.visit(c);
    return log;
  }

  private printerSetup(): LogSetup {
    const { repo, query, diff, context } = this;
    const { log } = query;
    const out = context.out;
    const color = diff.useColor(out);
    const format = log.format ?? { kind: "medium" };
    const user = format.kind === "user" || format.kind === "reference";
    const { selective } = this;
    let merges = log.mergeDiff ?? (query.settings.firstParent && !this.d.full ? "first-parent" : this.d.merges);
    if (merges === "separate" && query.settings.firstParent) merges = "first-parent";
    const wanted = diff.formats.size > (diff.has("no-output") ? 1 : 0) || selective || diff.exitCode || log.mergePatch === "merges" || merges === "remerge" || (merges === "separate" && this.d.objects === true) || this.d.full === true;
    const logDiff: LogDiff | null = wanted
      ? {
          options: diff,
          context,
          merges,
          root: log.root || repo.config.bool("log.showroot", true),
          always: log.always || (this.d.always && !selective),
          allPaths: log.combinedAllPaths,
          mergesOnly: this.mergesOnly,
          realParents: log.fullDiff && !query.settings.simplifyMerges,
          follow: diff.follow ? new FileFollower(repo, diff, context) : null,
          ...(this.lines ? { lines: { log: this.lines, merges: !selective } } : {}),
        }
      : null;
    return {
      out,
      options: log,
      format,
      date: log.date ?? (format.kind === "reference" ? undefined : this.configuredDate()),
      color,
      mailmap: this.mailmap,
      decorations: this.decorations(),
      decorate: this.decorateStyle(user, log.formatGiven) !== "no",
      source: this.source,
      parents: query.parents,
      children: query.children,
      notes: this.notes,
      email: { encodeHeaders: log.encodeEmailHeaders ?? true, subjectPrefix: `[${repo.config.get("format.subjectprefix") ?? "PATCH"}] ` },
      highlight: query.filter.highlighter(),
      diff: logDiff,
      nul: diff.nul,
      linePrefix: diff.linePrefix,
      reverse: query.settings.reverse,
    };
  }

  private configuredDate(): DateMode | undefined {
    const v = this.repo.config.get("log.date");
    return v === null ? undefined : parseDate(this.repo, v);
  }

  private decorateStyle(user: boolean, formatGiven: boolean): Decorate {
    let how = this.decorate ?? this.configuredStyle();
    if (this.decorate === null && formatGiven && (user || this.query.log.format?.kind === "raw")) how = "no";
    if (how === "auto") how = this.repo.ctx.stdout.isTTY ? "short" : "no";
    return how;
  }
  private configuredStyle(): Decorate {
    const e = this.repo.config.entry("log.decorate");
    return !e ? "auto" : e.value === null ? "short" : (decorateStyle(e.value) ?? "auto");
  }
  private decorations(): Decorations {
    const filter = { include: this.include, exclude: this.exclude, all: this.allRefs };
    return new Decorations(this.repo, () => decorationFilter(this.repo, filter), (this.decorate ?? this.configuredStyle()) === "full");
  }

  printer(): LogPrinter {
    return new LogPrinter(this.repo, this.setup);
  }

  /** Print what the walk finds. */
  async run(p: LogPrinter = this.printer()): Promise<void> {
    const { settings, log } = this.query;
    const { ctx } = this.repo;
    let left = -1;
    if ((this.selective || !this.d.always) && !settings.reverse) {
      left = settings.maxCount;
      settings.maxCount = -1;
      if (left === 0) return;
      // Only commits with something to show count.
      this.query.extraHooks.enough = () => left === 0;
    }
    const steps = this.query.walk();
    // Where the border begins shows only when a commit is printed, too late to look ahead.
    const ahead = log.graph && !(left > 0 && settings.boundary);
    for (const [w, next] of ahead ? withUpcoming(steps) : each(steps)) {
      if (left === 0 && !w.boundary) break;
      if (p.show(w, next) && left > 0) left--;
      const pause = ctx.stdout.settle?.() ?? ctx.breathe();
      if (pause) await pause;
    }
  }

  /** Print the objects that were named, one by one. */
  async runObjects(p: LogPrinter = this.printer()): Promise<void> {
    const { query, repo } = this;
    if (!query.noWalk) return this.run(p);
    const w = query.machine();
    if (query.walkReflogs) return;
    p.apart = true;
    for (const it of query.items) {
      const { name } = it;
      if (!repo.odb.has(it.oid)) throw fatal(`bad object ${name}`, "OBJECT_NOT_FOUND");
      const { oid, tags } = unwrapTags(repo, it.oid);
      for (const t of tags) p.tag(parseTag(repo.odb.read(t.oid).data, t.oid));
      const o = repo.odb.read(oid);
      if (o.type === "tree") p.tree(name, parseTree(o.data, repo.algo));
      else if (o.type === "blob") this.showBlob(o.data, it, oid);
      else for (const c of query.single(w, { oid, hidden: it.exclude, left: it.side === "left", bottom: it.exclude, name })) p.show(c);
    }
  }

  private showBlob(data: Uint8Array, it: RevisionItem, oid: Oid): void {
    const { diff, context } = this;
    const text = diff.textconvAsked && it.path !== undefined ? convertedBlob(this.repo, { path: it.path, mode: it.mode ?? MODE_FILE, oid }, diff, context) : null;
    context.out.write(text ?? bin(data));
  }

  /** The status to exit with. */
  status(): number {
    warnRenameLimit(this.diff);
    return diffStatus(this.diff);
  }
}

function* each(steps: Iterable<WalkedCommit>): Generator<[WalkedCommit, null]> {
  for (const w of steps) yield [w, null];
}

function decorateStyle(v: BStr): Decorate | null {
  if (/^(true|yes|on|1|)$/i.test(v)) return "short";
  if (/^(false|no|off|0)$/i.test(v)) return "no";
  return v === "short" || v === "full" || v === "auto" ? v : null;
}
