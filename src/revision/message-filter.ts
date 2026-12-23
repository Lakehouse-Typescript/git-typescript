import type { Mailmap } from "../mailmap.js";
import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { splitIdent } from "../ident.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { posixRegExp } from "../util/regex.js";
import { reencode } from "../worktree/convert.js";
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
  /** Notes that count as part of the message. */
  notes: ((oid: Oid) => BStr) | null = null;

  constructor(readonly repo: Repository) {}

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
    const type = this.type ?? configuredType(this.repo);
    const o = { extended: type === "extended", fixed: type === "fixed", perl: type === "perl", ignoreCase: this.ignoreCase };
    const all = (l: BStr[]): RegExp[] => l.map((p) => posixRegExp(p, o));
    const t = this.texts;
    this.compiled = { author: all(t.author), committer: all(t.committer), message: all(t.message), reflog: all(t.reflog) };
  }

  matches(oid: Oid, reflogMessage: BStr | null = null): boolean {
    if (!this.active) return true;
    this.prepare();
    const re = this.compiled!;
    const c = this.repo.commit(oid);
    if (re.author.length && !this.person(re.author, c.author)) return false;
    if (re.committer.length && !this.person(re.committer, c.committer)) return false;
    if (re.reflog.length && !re.reflog.some((r) => r.test(reflogMessage ?? ""))) return false;
    if (!re.message.length) return true;
    let text = c.message;
    if (c.encoding !== null) text = reencode(text, c.encoding, outputEncoding(this.repo)) ?? text;
    if (this.notes) text += (text.endsWith("\n") ? "" : "\n") + this.notes(oid);
    const hit = (r: RegExp): boolean => lineMatch(r, text);
    return (this.allMatch ? re.message.every(hit) : re.message.some(hit)) !== this.invert;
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
