import type { Mailmap } from "../mailmap.js";
import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { splitIdent } from "../ident.js";
import type { BStr } from "../util/bytes.js";
import { RESET } from "../util/color.js";
import { fatal } from "../util/errors.js";
import { posixRegExp, usesUtf8 } from "../util/regex.js";
import { reencode, sameEncoding } from "../worktree/convert.js";
import { outputEncoding } from "./pretty.js";

export type PatternType = "basic" | "extended" | "fixed" | "perl";
type Field = "author" | "committer" | "message" | "reflog";

/** --author, --committer, --grep and --grep-reflog, with the options that modify them. */
export class MessageFilter {
  private readonly texts: Record<Field, BStr[]> = { author: [], committer: [], message: [], reflog: [] };
  private compiled: Record<Field, RegExp[]> | null = null;
  type: PatternType | null = null;
  ignoreCase = false;
  allMatch = false;
  invert = false;
  mailmap: Mailmap | null = null;
  /** Encoding the patterns are in; "" for commits as they are. */
  encoding: BStr;
  /** Notes that count as part of the message. */
  notes: ((oid: Oid) => BStr) | null = null;

  constructor(readonly repo: Repository) {
    this.encoding = outputEncoding(repo);
  }

  add(field: Field, pattern: BStr): void {
    // Every line of a pattern is one of its own.
    this.texts[field].push(...pattern.split("\n"));
  }
  get active(): boolean {
    return Object.values(this.texts).some((l) => l.length > 0);
  }
  uses(field: Field): boolean {
    return this.texts[field].length > 0;
  }

  /** Compile, so that bad patterns are found before anything is printed. */
  prepare(): void {
    if (this.compiled || !this.active) return;
    this.repo.keepCommits();
    const type = this.type ?? configuredType(this.repo);
    if (type === "perl") throw fatal("cannot use Perl-compatible regexes when not compiled with USE_LIBPCRE", "UNSUPPORTED");
    const o = { extended: type === "extended", fixed: type === "fixed", ignoreCase: this.ignoreCase, utf8: usesUtf8(this.repo.ctx.env) };
    const all = (l: BStr[]): RegExp[] => l.map((p) => posixRegExp(p, o));
    const t = this.texts;
    this.compiled = { author: all(t.author), committer: all(t.committer), message: all(t.message), reflog: all(t.reflog) };
  }

  matches(oid: Oid, reflogMessage: BStr | null = null): boolean {
    if (!this.active) return true;
    this.prepare();
    const re = this.compiled!;
    const c = this.repo.commit(oid);
    const from = c.encoding ?? "UTF-8";
    const same = this.encoding === "" || sameEncoding(from, this.encoding);
    const shown = (text: BStr): BStr => (same ? text : (reencode(text, from, this.encoding) ?? text));
    if (re.author.length && !this.person(re.author, shown(c.author))) return false;
    if (re.committer.length && !this.person(re.committer, shown(c.committer))) return false;
    if (re.reflog.length && !re.reflog.some((r) => r.test(reflogMessage ?? ""))) return false;
    if (!re.message.length) return true;
    let text = shown(c.message);
    if (this.notes) text += (text.endsWith("\n") ? "" : "\n") + this.notes(oid);
    const hit = (r: RegExp): boolean => lineMatch(r, text);
    return (this.allMatch ? re.message.every(hit) : re.message.some(hit)) !== this.invert;
  }

  highlighter(): MatchHighlighter | null {
    if (!this.active) return null;
    this.prepare();
    return new MatchHighlighter(this.repo, this.compiled!);
  }

  private person(patterns: readonly RegExp[], line: BStr): boolean {
    const id = splitIdent(line);
    let who = line;
    if (id) {
      const m = this.mailmap?.map(id.name, id.email) ?? id;
      who = `${m.name} <${m.email}>`;
    }
    return patterns.some((r) => r.test(who));
  }
}

/** Colors what the message filters matched. */
export class MatchHighlighter {
  private readonly match: BStr;
  private readonly rest: BStr;
  private readonly patterns: Record<"author" | "committer" | "message", readonly RegExp[]>;

  constructor(repo: Repository, patterns: Record<"author" | "committer" | "message", readonly RegExp[]>) {
    const { config } = repo;
    this.match = config.color("color.grep.matchselected", config.color("color.grep.match", "\x1b[1;31m"));
    this.rest = config.color("color.grep.selected", "");
    const all = (l: readonly RegExp[]): RegExp[] => l.map((r) => new RegExp(r.source, r.flags.replace("g", "") + "g"));
    this.patterns = { author: all(patterns.author), committer: all(patterns.committer), message: all(patterns.message) };
  }

  paint(what: "author" | "committer" | "message", line: BStr): BStr {
    const patterns = this.patterns[what];
    let out = "";
    let at = 0;
    while (at < line.length) {
      let from = -1;
      let to = -1;
      for (const r of patterns) {
        r.lastIndex = at;
        const m = r.exec(line);
        if (!m || m[0] === "") continue;
        const end = m.index + m[0].length;
        if (from < 0 || m.index < from || (m.index === from && end > to)) [from, to] = [m.index, end];
      }
      if (from < 0) break;
      out += wrap(this.rest, line.slice(at, from)) + wrap(this.match, line.slice(from, to));
      at = to;
    }
    return at === 0 ? line : out + wrap(this.rest, line.slice(at));
  }
}

function wrap(color: BStr, s: BStr): BStr {
  return color === "" ? s : color + s + RESET;
}

function lineMatch(r: RegExp, text: BStr): boolean {
  if (!r.test(text)) return false;
  // Something like [^a] can match a newline; make sure one line is enough.
  return text.split("\n").some((l) => r.test(l));
}

/** grep.patternType, or what grep.extendedRegexp says. */
export function configuredType(repo: Repository): PatternType {
  const v = repo.config.get("grep.patterntype");
  if (v !== null && v !== "default") {
    if (v === "basic" || v === "extended" || v === "fixed" || v === "perl") return v;
    throw fatal(`bad grep.patterntype argument: ${v}`);
  }
  return repo.config.bool("grep.extendedregexp", false) ? "extended" : "basic";
}
