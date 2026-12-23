import { diffTrees } from "../diff/compare.js";
import { diffcore } from "../diff/diffcore.js";
import { showDiff } from "../diff/output.js";
import type { DiffFormat } from "../diff/types.js";
import { mailmap } from "../mailmap.js";
import type { Oid } from "../objects/hash.js";
import { mailbox, mimeHeaders, nonAscii, subjectHeader } from "../revision/email.js";
import { emailSubject, messageLines, PrettyPrinter } from "../revision/pretty.js";
import type { WalkedCommit } from "../revision/rev-list.js";
import { CommitCollector, Shortlog } from "../revision/shortlog.js";
import { bin, type BStr } from "../util/bytes.js";
import { formatDate } from "../util/date.js";
import { fatal, strerror } from "../util/errors.js";
import type { Output } from "../util/io.js";
import type { PatchSeries } from "./patch-series.js";

const SUBJECT = "*** SUBJECT HERE ***";
const BLURB = "*** BLURB HERE ***\n";
const MODERN = "%w(72)[%(count)/%(total)] %s";

/** The mail that introduces a series: description, list of commits and what changes altogether. */
export class CoverLetter {
  constructor(
    private readonly series: PatchSeries,
    /** First one first. */
    private readonly list: readonly WalkedCommit[],
    private readonly head: WalkedCommit,
  ) {}

  write(out: Output, prefix: BStr): void {
    const { repo, email, frame, query, o } = this.series;
    const encode = email.encodeHeaders ?? true;
    const charset = new PrettyPrinter(repo, { kind: "email" }, query.log.encoding === undefined ? {} : { encoding: query.log.encoding }).encoding;
    const me = o.from ?? repo.ident("committer");
    out.write(`From ${frame.id ?? this.head.oid} Mon Sep 17 00:00:00 2001\n${frame.lead}`);
    const { subject, body } = this.text();
    out.write(
      mailbox("From", me.name, me.email, charset, encode) +
        `\nDate: ${formatDate(me.date ?? { time: 0, tz: 0 }, { type: "rfc", local: false }, repo.ctx.clock)}\n` +
        subjectHeader(prefix, subject, charset, encode) + "\n" +
        (this.list.some((c) => nonAscii(bin(repo.odb.read(c.oid).data))) ? mimeHeaders(charset) : "") +
        (email.headers ?? "") + `\n${body}\n`,
    );
    this.commits(out);
    this.stat(out);
  }

  private text(): { subject: BStr; body: BStr } {
    const { o } = this.series;
    const text = o.coverText === "none" ? "" : this.description();
    if (text === "") return { subject: SUBJECT, body: BLURB };
    const { subject, rest } = emailSubject(text, false);
    const whole = o.coverText === "message" || (o.coverText === "auto" && subject.length > 100);
    return { subject: whole ? SUBJECT : subject, body: (whole ? messageLines(text, false) : rest).map((l) => l + "\n").join("") };
  }

  private description(): BStr {
    const { o, repo, query } = this.series;
    if (o.descriptionFile !== null) {
      try {
        return bin(repo.ctx.fs.readFile(o.descriptionFile.path));
      } catch (e) {
        throw fatal(`unable to read branch description file '${o.descriptionFile.shown}': ${strerror(e)}`);
      }
    }
    const tips = query.items.filter((it) => !it.exclude);
    if (tips.length !== 1) return "";
    const { name, oid } = tips[0]!;
    const ref = name === "HEAD" ? repo.headRef() : (name.startsWith("refs/heads/") ? name : `refs/heads/${name}`);
    if (!ref?.startsWith("refs/heads/") || repo.refs.oid(ref) !== oid) return "";
    return repo.config.get(`branch.${ref.slice(11)}.description`) ?? "";
  }

  private commits(out: Output): void {
    const { repo, o, query } = this.series;
    const { list } = this;
    const kind = o.commitList ?? "shortlog";
    if (kind === "shortlog") {
      const log = new Shortlog({ groups: [{ by: "author" }], email: false, summary: false, numbered: false, wrap: { width: 72, first: 2, rest: 4 } }, mailmap(repo));
      const collector = new CommitCollector(repo, log, null, {});
      for (const c of [...list].reverse()) collector.add(c.oid);
      for (const l of log.lines()) out.write(l);
      return;
    }
    const format = kind === "modern" ? MODERN : kind.startsWith("log:") ? kind.slice(4) : kind;
    if (kind !== "modern" && !kind.startsWith("log:") && !kind.includes("%")) {
      out.flush();
      throw fatal(`'${kind}' is not a valid format string`);
    }
    const printer = new PrettyPrinter(repo, { kind: "user", text: format }, { series: true, abbrev: query.log.abbrev ?? null });
    list.forEach((c, i) => out.write(printer.print(c.oid, { count: i + 1, total: list.length }) + "\n"));
    out.write("\n");
  }

  /** What the series changes, when it starts from one commit. */
  private stat(out: Output): void {
    const { repo, diff, context } = this.series;
    const mine = new Set(this.list.map((c) => c.oid));
    const roots = new Set<Oid>(this.list.flatMap((c) => c.shown).filter((p) => !mine.has(p)));
    if (roots.size !== 1) return;
    const [origin] = roots;
    const { formats, statWidth } = diff;
    diff.formats = new Set<DiffFormat>(["stat", "summary"]);
    diff.statWidth = 72;
    try {
      const cx = { ...context, out };
      showDiff(diffcore(diffTrees(repo, repo.node(origin!).tree, this.head.tree, diff), diff, cx), diff, cx);
    } finally {
      diff.formats = formats;
      diff.statWidth = statWidth;
    }
    out.write("\n");
  }
}
