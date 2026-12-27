import { splitIdent } from "../ident.js";
import { mailmap } from "../mailmap.js";
import type { Oid } from "../objects/hash.js";
import type { CommitNode, Repository } from "../repository.js";
import { revisions } from "../revision/parse.js";
import { trimEndBytes, type BStr } from "../util/bytes.js";
import { formatDate, formatTz, type DateMode, type GitDate } from "../util/date.js";
import type { Output } from "../util/io.js";
import { quotePath } from "../util/quote.js";
import { displayWidth } from "../util/width.js";
import { reencode, sameEncoding } from "../worktree/convert.js";
import type { FinalText } from "./moves.js";
import type { Entry, Origin } from "./origin.js";

export interface Person {
  name: BStr;
  email: BStr;
  date: GitDate;
}
interface Details {
  author: Person;
  committer: Person;
  summary: BStr;
}

export interface ReportOptions {
  /** Hide the name of commits where the search ended. */
  blankBoundary: boolean;
  showEmail: boolean;
  showName: boolean;
  showNumber: boolean;
  showScore: boolean;
  /** Commit and line number only. */
  terse: boolean;
  rawTime: boolean;
  annotate: boolean;
  /** Digits of object names; null for as many as it takes. */
  digits: number | null;
  date: DateMode;
  /** Null to print the bytes of the commit. */
  encoding: BStr | null;
  markIgnored: boolean;
  markUnblamable: boolean;
  /** Colors for lines of the same commit as the one before, and by age. */
  repeated: BStr | null;
  ages: { until: number; color: BStr }[] | null;
}

const DATE_WIDTH: Record<DateMode["type"], number> = {
  normal: 30, human: 16, relative: 22, short: 10, iso: 25, "iso-strict": 25, rfc: 31, raw: 16, unix: 10, strftime: 0,
};

/** Prints blamed lines in one of the formats. */
export class Report {
  private readonly details = new Map<Oid, Details>();
  private readonly told = new Set<Oid>();
  private readonly quoteHigh: boolean;

  constructor(
    private readonly repo: Repository,
    private readonly o: ReportOptions,
    private readonly out: Output,
    private readonly outsider: { node: CommitNode; who: Person; summary: BStr } | null,
    private readonly isBoundary: (c: CommitNode) => boolean,
  ) {
    this.quoteHigh = repo.config.bool("core.quotepath", true);
  }

  private of(c: CommitNode): Details {
    let d = this.details.get(c.oid);
    if (!d) this.details.set(c.oid, (d = this.read(c)));
    return d;
  }

  private read(c: CommitNode): Details {
    const { repo, outsider } = this;
    if (c === outsider?.node) {
      const { who, summary } = outsider;
      return { author: who, committer: who, summary };
    }
    const data = repo.commit(c.oid);
    const { encoding } = this.o;
    const from = data.encoding ?? "UTF-8";
    const text = (s: BStr): BStr => (encoding === null || sameEncoding(from, encoding) ? s : (reencode(s, from, encoding) ?? s));
    const person = (line: BStr): Person => {
      const id = splitIdent(line);
      if (!id) return { name: "(unknown)", email: "(unknown)", date: { time: 0, tz: 0 } };
      const { name, email } = mailmap(repo).map(text(id.name), text(id.email));
      return { name, email, date: id.date ?? { time: 0, tz: 0 } };
    };
    const line = /^(?:[ \t\r\v\f]*\n)*([^\n]*)/.exec(data.message)![1]!;
    return { author: person(data.author), committer: person(data.committer), summary: line === "" ? `(${c.oid})` : trimEndBytes(text(line)) };
  }

  /** The commit of an entry with what is known about it. `again` repeats that for commits seen before. */
  private describe(o: Origin, again: boolean): BStr {
    if (this.told.has(o.commit.oid) && !again) return "";
    this.told.add(o.commit.oid);
    const { author, committer, summary } = this.of(o.commit);
    let s = "";
    for (const [role, p] of [["author", author], ["committer", committer]] as const) {
      s += `${role} ${p.name}\n${role}-mail <${p.email}>\n${role}-time ${p.date.time}\n${role}-tz ${formatTz(p.date.tz)}\n`;
    }
    return `${s}summary ${summary}\n${this.isBoundary(o.commit) ? "boundary\n" : ""}`;
  }

  private place(o: Origin): BStr {
    const { previous } = o;
    const path = (p: BStr): BStr => quotePath(p, this.quoteHigh);
    return `${previous ? `previous ${previous.commit.oid} ${path(previous.path)}\n` : ""}filename ${path(o.path)}\n`;
  }

  /** For --incremental. */
  tell(e: Entry): void {
    const { origin: o } = e;
    this.out.write(`${o.commit.oid} ${e.from + 1} ${e.line + 1} ${e.count}\n${this.describe(o, false)}${this.place(o)}`);
    this.out.flush();
  }

  porcelain(entries: readonly Entry[], lines: readonly BStr[], again: boolean): void {
    const { o } = this;
    // Names of files are left out later on, unless a commit is there with several.
    const paths = new Map<Oid, Set<BStr>>();
    for (const { origin } of entries) {
      const set = paths.get(origin.commit.oid);
      if (set) set.add(origin.path);
      else paths.set(origin.commit.oid, new Set([origin.path]));
    }
    for (const e of entries) {
      const { oid } = e.origin.commit;
      const tell = (all: boolean): BStr => {
        const s = this.describe(e.origin, again);
        return s !== "" || (all && paths.get(oid)!.size > 1) ? s + this.place(e.origin) : "";
      };
      const marks = (o.markUnblamable && e.unblamable ? "unblamable\n" : "") + (o.markIgnored && e.ignored ? "ignored\n" : "");
      let s = `${oid} ${e.from + 1} ${e.line + 1} ${e.count}\n${tell(true)}${marks}`;
      for (let i = 0; i < e.count; i++) {
        if (i > 0) s += `${oid} ${e.from + 1 + i} ${e.line + 1 + i}\n${again ? tell(false) : ""}${marks}`;
        s += `\t${complete(lines[e.line + i]!)}`;
      }
      this.out.write(s);
    }
  }

  /** One line of text for each line, after what is known about it. */
  table(entries: readonly Entry[], text: FinalText, path: BStr): void {
    const { o } = this;
    if (!entries.length) return;
    const width = this.idWidth(entries);
    const name = (e: Entry): BStr => {
      const { author } = this.of(e.origin.commit);
      return o.showEmail ? `<${author.email}>` : author.name;
    };
    const widest = (of: (e: Entry) => number): number =>
      entries.reduce((width, entry) => Math.max(width, of(entry)), 0);
    const nameWidth = widest((e) => displayWidth(name(e)));
    const pathWidth = o.showName || entries.some((e) => e.origin.path !== path) ? widest((e) => displayWidth(e.origin.path)) : 0;
    const digits = (n: number): number => String(n).length;
    const fromWidth = widest((e) => digits(e.from + e.count));
    const lineWidth = widest((e) => digits(e.line + e.count));
    const uses = o.showScore ? countUses(entries) : null;
    const scoreWidth = uses ? digits(widest((e) => text.weight(e.line, e.count))) : 0;
    let last: Oid | null = null;
    for (const e of entries) {
      const { commit } = e.origin;
      const when = this.date(this.of(commit).author.date);
      let id = this.marks(e);
      const digitsLeft = Math.max(width - id.length, 0);
      id += o.blankBoundary && this.isBoundary(commit) ? " ".repeat(Math.min(digitsLeft, commit.oid.length)) : commit.oid.slice(0, digitsLeft);
      if (o.annotate) {
        const head = `${id}\t(${name(e).padStart(10)}\t${when.padStart(10)}\t`;
        for (let i = 0; i < e.count; i++) this.out.write(`${head}${e.line + i + 1})${complete(text.lines[e.line + i]!)}`);
        continue;
      }
      const score = uses ? ` ${String(text.weight(e.line, e.count)).padStart(scoreWidth)} ${String(uses.get(e.origin)).padStart(2, "0")}` : "";
      const file = pathWidth ? " " + padEnd(e.origin.path, pathWidth) : "";
      const who = o.terse ? "" : ` (${padEnd(name(e), nameWidth)} ${when.padStart(10)}`;
      const aged = o.ages ? (o.ages.find((a) => this.of(commit).author.date.time <= a.until) ?? o.ages[o.ages.length - 1]!).color : null;
      for (let i = 0; i < e.count; i++) {
        const color = o.repeated !== null && (i > 0 || last === commit.oid) ? o.repeated : aged;
        const from = o.showNumber ? ` ${String(e.from + i + 1).padStart(fromWidth)}` : "";
        const head = `${id}${score}${file}${from}${who} ${String(e.line + i + 1).padStart(lineWidth)}) `;
        this.out.write((color === null ? head : `${color}${head}\x1b[m`) + complete(text.lines[e.line + i]!));
      }
      last = commit.oid;
    }
  }

  private marks(e: Entry): BStr {
    const { o } = this;
    const boundary = this.isBoundary(e.origin.commit) && !o.blankBoundary && !o.annotate;
    return `${boundary ? "^" : ""}${o.markUnblamable && e.unblamable ? "*" : ""}${o.markIgnored && e.ignored ? "?" : ""}`;
  }

  private idWidth(entries: readonly Entry[]): number {
    const { digits } = this.o;
    const { hexsz } = this.repo.algo;
    const marks = entries.reduce((width, entry) => Math.max(width, this.marks(entry).length), 0);
    if (digits !== null) return digits < hexsz ? Math.min(digits + marks, hexsz) : digits;
    const names = revisions(this.repo);
    let longest = 0;
    const ids = new Set<Oid>();
    for (const entry of entries) ids.add(entry.origin.commit.oid);
    for (const oid of ids) longest = Math.max(longest, names.abbrev(oid).length);
    return longest + marks;
  }

  private date(d: GitDate): BStr {
    const { o, repo } = this;
    if (o.rawTime) return `${d.time} ${formatTz(d.tz)}`;
    const { clock } = repo.ctx;
    const width = o.date.type === "strftime" ? formatDate({ time: 0, tz: 0 }, o.date, clock).length : DATE_WIDTH[o.date.type];
    return padEnd(formatDate(d, o.date, clock), width);
  }
}

/** The last line of a file may lack its newline. */
const complete = (line: BStr): BStr => (line.endsWith("\n") ? line : line + "\n");
const padEnd = (s: BStr, width: number): BStr => s + " ".repeat(Math.max(width - displayWidth(s), 0));

/** How many entries and later versions each version is still needed for. */
function countUses(entries: readonly Entry[]): Map<Origin, number> {
  const uses = new Map<Origin, number>();
  const use = (o: Origin | null): void => {
    for (; o; o = o.previous) {
      const n = uses.get(o) ?? 0;
      uses.set(o, n + 1);
      if (n > 0) return;
    }
  };
  for (const e of entries) use(e.origin);
  return uses;
}
