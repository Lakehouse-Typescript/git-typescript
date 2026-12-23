import type { Context } from "../context.js";
import { splitIdent } from "../ident.js";
import type { Mailmap } from "../mailmap.js";
import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { trimBytes, type BStr } from "../util/bytes.js";
import { wrapText } from "../util/width.js";
import { parseTrailers, TrailerConfig, unfoldValue } from "../commit/trailers.js";
import { parsePretty, PrettyPrinter, type PrettyFormat, type PrettyOptions } from "./pretty.js";

/** Commits by who made them, as `git shortlog` lists them. */

export type ShortlogGroup = { by: "author" } | { by: "committer" } | { by: "trailer"; key: BStr } | { by: "format"; format: BStr };

export interface ShortlogOptions {
  groups: readonly ShortlogGroup[];
  email: boolean;
  /** Counts only. */
  summary: boolean;
  /** Most commits first. */
  numbered: boolean;
  wrap: { width: number; first: number; rest: number } | null;
}

export class Shortlog {
  private readonly people = new Map<BStr, BStr[]>();
  private readonly counts = new Map<BStr, number>();

  constructor(
    readonly o: ShortlogOptions,
    private readonly mailmap: Mailmap,
  ) {}

  /** A name as the list shows it, or null when the text names nobody. */
  person(ident: BStr): BStr | null {
    const id = splitIdent(ident);
    if (!id) return null;
    const { name, email } = this.mailmap.map(id.name, id.email);
    return this.o.email ? `${name} <${email}>` : name;
  }

  /** Newest first, as a walk gives them. */
  add(who: BStr, about: BStr): void {
    this.counts.set(who, (this.counts.get(who) ?? 0) + 1);
    if (this.o.summary) return;
    let l = this.people.get(who);
    if (!l) this.people.set(who, (l = []));
    l.push(oneLine(about));
  }

  *lines(): Generator<BStr> {
    const { numbered, summary, wrap } = this.o;
    const who = [...this.counts].sort((a, b) => (numbered ? b[1] - a[1] : 0) || (a[0] < b[0] ? -1 : 1));
    for (const [name, count] of who) {
      if (summary) {
        yield `${String(count).padStart(6)}\t${name}\n`;
        continue;
      }
      yield `${name} (${count}):\n`;
      for (const s of this.people.get(name)!.reverse()) yield (wrap ? wrapText(s, wrap.first, wrap.rest, wrap.width) : "      " + s) + "\n";
      yield "\n";
    }
  }
}

/** The first paragraph on one line, without a "[PATCH ...]" in front. */
function oneLine(text: BStr): BStr {
  let s = text.replace(/^\s+/, "");
  if (s.startsWith("[PATCH")) {
    const end = s.indexOf("]");
    if (end >= 0) s = s.slice(end + 1).replace(/^[ \t]+/, "");
  }
  const lines = s.split("\n").map(trimBytes);
  const end = lines.indexOf("");
  return lines.slice(0, end < 0 ? undefined : end).join(" ");
}

/** Puts the commits of a repository on the list. */
export class CommitCollector {
  private readonly groups: ((oid: Oid) => Iterable<BStr>)[];
  private readonly subject: PrettyPrinter;

  constructor(
    repo: Repository,
    private readonly log: Shortlog,
    format: PrettyFormat | null,
    pretty: PrettyOptions,
  ) {
    const printer = (text: BStr): PrettyPrinter => new PrettyPrinter(repo, { kind: "user", text }, pretty);
    this.subject = format?.text !== undefined ? new PrettyPrinter(repo, format, pretty) : printer("%s");
    const trailers = new TrailerConfig(repo.config, repo.ctx);
    this.groups = log.o.groups.map((g) => {
      if (g.by === "trailer") {
        const key = g.key.toLowerCase();
        return function* (oid): Iterable<BStr> {
          for (const l of parseTrailers(repo.commit(oid).message, trailers, false).lines) {
            if (l.key?.toLowerCase() !== key) continue;
            const value = unfoldValue(l.value);
            yield log.person(value) ?? value;
          }
        };
      }
      const text = g.by === "format" ? g.format : (g.by === "author" ? "%aN" : "%cN") + (log.o.email ? (g.by === "author" ? " <%aE>" : " <%cE>") : "");
      const p = g.by === "format" ? new PrettyPrinter(repo, parsePretty(repo, text), pretty) : printer(text);
      return (oid) => [p.print(oid)];
    });
  }

  add(oid: Oid): void {
    const about = this.log.o.summary ? "" : this.subject.print(oid) || "<none>";
    const seen = new Set<BStr>();
    for (const names of this.groups) {
      for (const who of names(oid)) {
        if (seen.has(who)) continue;
        seen.add(who);
        this.log.add(who, about);
      }
    }
  }
}

/** Read what `git log` has printed. */
export function collectLog(ctx: Context, log: Shortlog, role: "author" | "committer"): void {
  const heads = role === "author" ? ["Author: ", "author "] : ["Commit: ", "committer "];
  const { stdin } = ctx;
  for (let l = stdin.readLine(); l !== null; l = stdin.readLine()) {
    const line = l;
    const head = heads.find((h) => line.startsWith(h));
    if (head === undefined) continue;
    let next = stdin.readLine();
    while (next !== null && next !== "") next = stdin.readLine();
    while (next === "") next = stdin.readLine();
    const who = log.person(line.slice(head.length));
    if (who !== null) log.add(who, next ?? "");
  }
}
