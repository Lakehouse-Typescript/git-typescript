import { showCommitDiff, type CommitDiffOptions } from "../diff/commit-diff.js";
import type { LineLog } from "../diff/line-log.js";
import type { DiffOptions } from "../diff/options.js";
import type { ShowContext } from "../diff/output.js";
import type { DisplayNotes } from "../notes.js";
import type { Oid } from "../objects/hash.js";
import type { TagData } from "../objects/commit.js";
import { MODE_TREE, type TreeEntry } from "../objects/tree.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { RESET } from "../util/color.js";
import type { DateMode } from "../util/date.js";
import type { Output } from "../util/io.js";
import { decorationColors, type Decorations } from "./decorations.js";
import { LaneGraph, type Upcoming } from "./graph-draw.js";
import { graphStyle, GraphText } from "./graph-text.js";
import type { LogOptions, MergeDiff } from "./log-options.js";
import { signatureLines } from "./log-signature.js";
import type { FileFollower } from "./follow.js";
import type { MatchHighlighter } from "./message-filter.js";
import { PrettyPrinter, type CommitExtras, type EmailOptions, type PrettyFormat } from "./pretty.js";
import type { WalkedCommit } from "./rev-list.js";

/** Prints commits the way log, show and their relatives do: name, message, notes and changes. */

/** What a series of mails adds to its commits. */
export interface MailFrame {
  /** Name in the first line instead of the commit's. */
  id: Oid | null;
  /** Header lines before the author. */
  lead: BStr;
}

export interface LogSetup {
  out: Output;
  options: LogOptions;
  format: PrettyFormat;
  date: DateMode | undefined;
  color: boolean;
  mailmap: boolean;
  decorations: Decorations;
  /** Show them next to the commit's name. */
  decorate: boolean;
  /** Also show which argument led to a commit. */
  source: boolean;
  parents: boolean;
  children: boolean;
  notes: DisplayNotes | null;
  email?: EmailOptions;
  mail?: MailFrame;
  highlight: MatchHighlighter | null;
  diff: LogDiff | null;
  /** Ends records instead of a newline. */
  nul: boolean;
  /** Starts every line. */
  linePrefix: BStr;
  /** Oldest commits come first. */
  reverse?: boolean;
}

export interface LogDiff {
  options: DiffOptions;
  context: ShowContext;
  merges: MergeDiff;
  /** Show what a first commit adds. */
  root: boolean;
  /** Commits without changes are listed too. */
  always: boolean;
  allPaths: boolean;
  /** Leave out the changes of ordinary commits. */
  mergesOnly?: boolean;
  /** Compare with the parents a commit really has, not those it is shown with. */
  realParents?: boolean;
  follow: FileFollower | null;
  /** Only the lines of -L are shown, and of merges at most the message. */
  lines?: { log: LineLog; merges: boolean };
}

export class LogPrinter {
  private readonly pretty: PrettyPrinter;
  private readonly graph: LaneGraph | null;
  private readonly text: GraphText;
  private readonly eol: BStr;
  /** Records end with something, instead of having it between them. */
  private readonly terminated: boolean;
  private shown = false;
  private previous: WalkedCommit | null = null;
  private broken = false;
  /** Commits were named one by one: none goes on from another. */
  apart = false;
  /** The last message ended in the middle of a line. */
  private openLine = false;
  /** Notes in a mail have the line that ends the message before them. */
  private dashed = false;

  constructor(
    readonly repo: Repository,
    private readonly s: LogSetup,
  ) {
    const { options: o, format } = s;
    this.pretty = new PrettyPrinter(repo, format, {
      ...(s.date ? { date: s.date } : {}),
      abbrev: o.abbrev,
      color: s.color,
      encoding: o.encoding,
      expandTabs: o.expandTabs,
      mailmap: s.mailmap,
      decorations: s.decorations,
      notes: s.notes !== null,
      source: true,
      ...(s.email ? { email: s.email } : {}),
      ...(s.highlight && s.color ? { highlight: s.highlight } : {}),
    });
    this.graph = o.graph ? new LaneGraph(graphStyle(repo, { color: s.color, limit: o.graphLaneLimit, indent: o.graphIndent })) : null;
    this.text = new GraphText(this.graph, s.linePrefix, (t) => s.out.write(t));
    this.eol = s.nul ? "\0" : "\n";
    this.terminated = format.terminator ?? false;
  }

  /** Go on somewhere else, as if nothing had been printed yet. */
  redirect(out: Output): void {
    this.s.out = out;
    if (this.s.diff) this.s.diff.context.out = out;
    this.shown = this.openLine = false;
  }

  /** `next` tells the graph about the commit after this one. Returns whether anything was printed. */
  show(c: WalkedCommit, next: Upcoming | null = null): boolean {
    const { diff } = this.s;
    this.markBreak(c);
    this.graph?.next(c.oid, c.links ?? { edges: c.shown, root: false }, c.mark === "" ? "*" : c.boundary ? "o" : c.mark, next);
    let done = false;
    if (diff && !(diff.mergesOnly && this.compared(c).length < 2)) done = this.changes(c, diff);
    if (!done && (!diff || (diff.always && (!diff.lines || c.boundary)))) {
      this.header(c, null, this.combined(c));
      done = true;
    }
    if (done) this.finish();
    return done;
  }

  /** With --show-linear-break, point out that a commit does not go on from the one before. */
  private markBreak(c: WalkedCommit): void {
    const { options: o, out, reverse } = this.s;
    if (o.linearBreak === null) return;
    // Commits at the border are not looked at themselves.
    if (!c.boundary) {
      const [younger, older] = reverse ? [c, this.previous] : [this.previous, c];
      this.broken = this.previous !== null && (this.apart || !parentsOf(younger!).includes(older!.oid));
      this.previous = c;
    }
    if (this.broken) out.write(`\n${o.linearBreak}\n`);
  }

  /** An annotated tag. */
  tag(tag: TagData): void {
    const { kind } = this.s.format;
    const { tagger } = tag;
    this.titled(`tag ${tag.tag}`, (tagger === null || kind === "oneline" ? "" : this.pretty.tagger(tagger)) + "\n" + tag.message);
  }

  /** The names in a tree. */
  tree(name: BStr, entries: readonly TreeEntry[]): void {
    this.titled(`tree ${name}`, "\n" + entries.map((e) => e.name + (e.mode === MODE_TREE ? "/\n" : "\n")).join(""));
  }

  private titled(title: BStr, text: BStr): void {
    const { s } = this;
    const lead = this.shown ? "\n" : "";
    this.shown = true;
    this.openLine = false;
    s.out.write(`${lead}${s.color ? decorationColors(this.repo).commit + title + RESET : title}\n${text}`);
  }

  /** What a commit is compared with. */
  private compared(c: WalkedCommit): readonly Oid[] {
    return this.s.diff?.realParents ? c.parents : parentsOf(c);
  }

  private combined(c: WalkedCommit): boolean {
    const merges = this.s.diff?.merges;
    return this.compared(c).length > 1 && (merges === "combined" || merges === "dense");
  }

  private changes(c: WalkedCommit, diff: LogDiff): boolean {
    const { options, context, merges, follow, lines } = diff;
    if (lines && c.parents.length > 1) {
      if (lines.merges) this.header(c, null, false);
      return lines.merges;
    }
    const user = options.linePrefix;
    const header: CommitDiffOptions["header"] = (parent, changesFollow = true) => this.header(c, parent, changesFollow);
    follow?.enter(c.oid);
    const spec = options.pathspec;
    // Changes against all parents have to be in the same file.
    if (follow && this.combined(c) && !follow.leave(c.oid, parentsOf(c))) {
      header(null);
      return true;
    }
    options.pathspec = spec;
    const compare: CommitDiffOptions["compare"] = lines ? () => lines.log.changes(c.oid) : follow ? (from, to) => follow.compare(from, to) : undefined;
    try {
      options.linePrefix = this.text.padding();
      return showCommitDiff(this.repo, c.oid, this.compared(c), options, context, { merges, root: diff.root, allPaths: diff.allPaths, always: this.combined(c), header, ...(compare ? { compare } : {}) });
    } finally {
      if (!this.combined(c)) follow?.leave(c.oid, parentsOf(c));
      options.linePrefix = user;
    }
  }

  private finish(): void {
    this.text.newLine();
  }

  private short(oid: Oid): BStr {
    return this.s.options.abbrevCommit ? this.pretty.short(oid) : oid;
  }

  /** The line that names the commit. */
  private title(c: WalkedCommit, parent: Oid | null): BStr {
    const { s } = this;
    const { kind } = s.format;
    if (kind === "user" || kind === "reference") return "";
    if (kind === "email" || kind === "mboxrd") return `From ${s.mail?.id ?? c.oid} Mon Sep 17 00:00:00 2001\n${s.mail?.lead ?? ""}`;
    const mark = this.graph || c.mark === "" ? "" : c.mark + " ";
    let t = (kind === "oneline" ? "" : "commit ") + mark + this.short(c.oid);
    if (s.parents) for (const p of s.diff ? parentsOf(c) : c.shown) t += " " + this.short(p);
    if (s.children) for (const p of c.children ?? []) t += " " + this.short(p);
    if (parent !== null) t += ` (from ${this.short(parent)})`;
    if (s.color) t = decorationColors(this.repo).commit + t + RESET;
    if (s.source && c.source !== undefined) t += "\t" + c.source;
    if (s.decorate) t += s.decorations.format(c.oid, s.color);
    if (kind !== "oneline") return t + "\n";
    return t + " ";
  }

  private header(c: WalkedCommit, parent: Oid | null, diffFollows: boolean): void {
    const { s, text } = this;
    const { kind } = s.format;
    const { options: o } = s;
    if (this.shown && !this.terminated) {
      if (this.openLine || s.nul) s.out.write(this.eol);
      else text.gap(this.eol);
    }
    this.shown = true;
    text.begin();
    let t = this.title(c, parent);
    const oneline = kind === "oneline";
    if (c.reflog && t !== "" && kind !== "email" && kind !== "mboxrd") {
      const { selector, entry } = c.reflog;
      const message = entry.message.replace(/\n+$/, "");
      if (oneline) {
        text.write(`${t}${selector}: ${message}${this.terminated && s.nul ? "" : "\n"}`);
        this.openLine = false;
        return;
      }
      t += `Reflog: ${selector} (${entry.who})\nReflog message: ${message}\n`;
    }
    text.write(t);
    if (o.showSignature) text.write(signatureLines(this.repo, c, s.color));
    const body = this.body(c);
    const bare = s.format.kind === "user" && s.format.text === "";
    if (o.logSize) text.write(`log size ${body.length}\n`);
    text.write(body);
    this.openLine = !body.endsWith("\n");
    text.rest();
    if (this.terminated && !bare) {
      text.write(this.eol);
      text.newLine();
    }
    if (!diffFollows || bare || (oneline && !this.combined(c)) || !this.printsChanges()) return;
    const d = s.diff!.options;
    if (this.combined(c)) text.separate(this.eol);
    else text.separate(d.has("patch") && d.has("stat") && !this.dashed ? "---\n" : "\n");
  }
  private printsChanges(): boolean {
    const d = this.s.diff!.options;
    return d.formats.size > 0 && !(d.formats.size === 1 && d.has("no-output"));
  }

  private body(c: WalkedCommit): BStr {
    const { s } = this;
    const user = s.format.kind === "user" || s.format.kind === "reference";
    const x: CommitExtras = {
      parents: parentsOf(c),
      ...(this.graph ? { column: this.graph.columns } : {}),
      mark: c.mark === "" ? ">" : c.mark,
      ...(c.source === undefined ? {} : { source: c.source }),
      ...(c.reflog ? { reflog: c.reflog } : {}),
      ...(s.notes ? { notes: () => this.pretty.notes(s.notes!, c.oid, true) } : {}),
    };
    let body = this.pretty.print(c.oid, x);
    this.dashed = false;
    if (!s.notes || user) return body;
    const notes = this.pretty.notes(s.notes, c.oid, false);
    if (notes === "") return body;
    const { kind } = s.format;
    this.dashed = kind === "email" || kind === "mboxrd";
    if (this.dashed) body += "---\n";
    return body + (kind === "oneline" ? "\n" : "") + notes;
  }
}

/** Parents after simplification, once the commit has been read. */
function parentsOf(c: WalkedCommit): readonly Oid[] {
  return c.unread ? c.parents : c.shown;
}

/** Looks ahead for the graph, which draws a commit depending on what follows. */
export function* withUpcoming(steps: Iterable<WalkedCommit>): Generator<[WalkedCommit, Upcoming | null]> {
  const it = steps[Symbol.iterator]();
  const take = (): WalkedCommit | null => {
    const r = it.next();
    return r.done ? null : r.value;
  };
  let a = take();
  let b = a && take();
  while (a) {
    const c: WalkedCommit | null = b && take();
    yield [a, b && { oid: b.oid, root: !b.boundary && (b.links?.root ?? false), last: c === null }];
    a = b;
    b = c;
  }
}
