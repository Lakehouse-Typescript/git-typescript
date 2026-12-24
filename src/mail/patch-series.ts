import type { Invocation } from "../cli/command.js";
import { signOff } from "../commit/signoff.js";
import { TrailerConfig } from "../commit/trailers.js";
import type { DiffOptions } from "../diff/options.js";
import { warnRenameLimit, type ShowContext } from "../diff/output.js";
import { prepareDiff } from "../diff/run.js";
import type { Oid } from "../objects/hash.js";
import type { CommitNode, Repository } from "../repository.js";
import { Decorations, decorationFilter } from "../revision/decorations.js";
import type { DisplayNotes } from "../notes.js";
import { LogPrinter, type MailFrame } from "../revision/log-print.js";
import { patchTwins } from "../revision/patch-twins.js";
import { expandFormat, type EmailOptions, type PrettyFormat } from "../revision/pretty.js";
import { RevisionQuery, type WalkedCommit } from "../revision/rev-list.js";
import type { BStr } from "../util/bytes.js";
import { fatal, isErrno, strerror } from "../util/errors.js";
import { mkdirs } from "../util/fsutil.js";
import { FdOutput, type Output } from "../util/io.js";
import { Progress } from "../util/progress.js";
import { baseInfo } from "./base-info.js";
import { CoverLetter } from "./cover-letter.js";
import { patchFileName } from "./patch-name.js";
import { PreviousRound } from "./previous-round.js";
import type { SeriesOptions } from "./series-options.js";
import { Thread } from "./thread.js";

/** Turns commits into mails with a patch each, as `git format-patch` does. */
export class PatchSeries {
  readonly repo: Repository;
  readonly diff: DiffOptions;
  readonly context: ShowContext;
  readonly email: EmailOptions = {};
  readonly frame: MailFrame;
  readonly thread: Thread;
  /** Number of the last mail. */
  total = 0;
  private target: "stdout" | "file" | "directory";

  constructor(
    readonly c: Invocation,
    readonly query: RevisionQuery,
    readonly o: SeriesOptions,
  ) {
    const { repo } = query;
    this.repo = repo;
    this.diff = query.diff!;
    this.target = o.target(this.diff.outputFile !== null);
    this.settleFormats();
    this.context = prepareDiff(repo, this.diff, query.log.fullDiff ? [] : query.pathArgs);
    this.thread = new Thread(repo, o);
    this.frame = { id: o.zeroCommit ? repo.algo.nullOid : null, lead: "" };
    Object.assign(this.email, {
      from: o.from, forceInBodyFrom: o.forceInBodyFrom, preserveSubject: o.keepSubject,
      encodeHeaders: query.log.encodeEmailHeaders ?? repo.config.bool("format.encodeemailheaders", true), headers: this.headers(),
    });
    if (o.signOff) {
      const me = repo.ident("committer");
      const trailers = new TrailerConfig(repo.config, repo.ctx);
      this.email.sign = (message) => signOff(message, me, trailers, { once: true });
    }
  }

  private settleFormats(): void {
    const { diff, o } = this;
    const silent = diff.has("no-output");
    for (const f of ["name-only", "name-status", "check"] as const) if (diff.has(f)) throw fatal(`--${f} does not make sense`);
    if (this.query.log.mergeDiff === "remerge") throw fatal("--remerge-diff does not make sense");
    diff.addFormat("patch");
    if (!o.patchOnly && !silent && diff.formats.size === 1) for (const f of ["stat", "summary"] as const) diff.addFormat(f);
    if (!diff.statWidth) diff.statWidth = 72;
    diff.fitTerminal = false;
    if (this.query.log.abbrev === undefined) diff.abbrev = -1;
    diff.rotateLoosely = true;
    if (o.binary) diff.binary = true;
    diff.recursive = true;
  }

  private headers(): BStr {
    const { o } = this;
    const people = (label: string, l: readonly BStr[]): BStr => (l.length ? `${label}: ${l.join(",\n    ")}\n` : "");
    return o.headers.map((h) => h + "\n").join("") + people("To", o.to) + people("Cc", o.cc);
  }

  async run(): Promise<number> {
    const { o, repo, c } = this;
    const { log } = this.query;
    const notes = log.usesNotes(false) ? log.notes.open(repo) : null;
    const list = this.commits();
    if (!list.length) return 0;
    const head = list[list.length - 1]!;
    const origin = originOf(list);
    const start = o.startNumber < 0 ? 1 : o.startNumber;
    this.total = list.length + start - 1;
    const reviewed = o.interdiff !== null || o.rangeDiff !== null;
    const cover = o.cover === "auto" || (o.cover === null && reviewed) ? list.length > 1 : (o.cover ?? false);
    const numbered = !o.keepSubject && (o.numbered ?? (list.length > 1 || cover));
    const numbering = (nr: number): BStr => {
      const place = numbered ? `${String(nr).padStart(String(this.total).length, "0")}/${this.total}` : "";
      const tag = o.keepSubject ? "" : [o.subjectTag, place].filter((t) => t !== "").join(" ");
      return tag === "" ? "" : `[${tag}] `;
    };
    for (const [name, given] of [["interdiff", o.interdiff], ["range-diff", o.rangeDiff]] as const) {
      if (given !== null && !cover && list.length > 1) throw fatal(`--${name} requires --cover-letter or single patch`);
    }
    if (o.creationFactor !== null && o.rangeDiff === null) throw fatal("the option '--creation-factor' requires '--range-diff'");
    const previous = new PreviousRound(this, head);
    await previous.load(origin);
    let base = o.base === null ? "" : baseInfo(repo, o.base, list.map((x) => x.oid));
    const printer = this.printer(notes);
    const progress = o.progress ? Progress.delayed(c.ctx, "Generating patches", list.length) : null;
    const finish = (out: Output, closing: BStr): void => {
      out.write((base === "" ? "" : `\n${base}`) + closing);
      base = "";
    };
    const signature = o.signature ? `-- \n${o.signature}${o.signature.endsWith("\n") ? "" : "\n"}\n` : "";
    if (this.target === "stdout") printer.redirect(c.ctx.stdout);
    if (cover) {
      this.deliver(patchFileName(0, "cover-letter", o), (out) => {
        this.frame.lead = this.thread.next(null);
        new CoverLetter(this, list, head, origin).write(out, numbering(0));
        previous.letter(out);
        finish(out, signature);
      });
    }
    list.forEach((commit, i) => {
      progress?.update(i + 1);
      const nr = start + i;
      const name = patchFileName(nr, expandFormat(repo, commit.oid, "%f"), o);
      this.email.subjectPrefix = numbering(nr);
      this.frame.lead = this.thread.next(commit.oid);
      if (o.attach) this.attach(name);
      this.deliver(name, (out) => {
        if (this.target === "directory") printer.redirect(out);
        printer.show(commit);
        if (!cover) previous.comment(out);
        finish(out, o.attach ? `\n--${DASHES}${o.attach.boundary}--\n\n\n` : signature);
      });
    });
    progress?.stop();
    warnRenameLimit(this.diff);
    return 0;
  }

  /** The commits of the series, first one first. */
  private commits(): WalkedCommit[] {
    const { query, repo } = this;
    const list: WalkedCommit[] = [];
    let upstream: Set<Oid> | null = null;
    if (this.o.skipUpstream) {
      if (query.items.length !== 2) throw fatal("need exactly one range");
      const [since] = query.exclude;
      const [until] = query.include;
      if (!since || !until) throw fatal("not a range");
      const side = (from: Oid, to: Oid): CommitNode[] => [...RevisionQuery.parse(repo, ["--no-merges", to, `^${from}`]).walk()];
      upstream = patchTwins(repo, side(until.oid, since.oid), side(since.oid, until.oid), query.paths);
    }
    for (const w of query.walk()) if (!w.boundary && !upstream?.has(w.oid)) list.push(w);
    return list.reverse();
  }

  private printer(notes: DisplayNotes | null): LogPrinter {
    const { repo, query, context, diff } = this;
    const { log } = query;
    const given = log.format;
    const quoted = given?.kind === "mboxrd" || (this.o.mboxrd && this.target === "stdout" && given?.kind !== "medium");
    const format: PrettyFormat = { kind: quoted ? "mboxrd" : "email", ...(given?.terminator ? { terminator: true } : {}) };
    return new LogPrinter(repo, {
      out: context.out, options: log, format, date: undefined, color: false, mailmap: false,
      decorations: new Decorations(repo, decorationFilter(repo, { include: [], exclude: [], all: false }), false), decorate: false,
      source: false, parents: query.parents, children: query.children,
      notes,
      email: this.email, mail: this.frame, highlight: null,
      diff: {
        options: diff, context, merges: log.mergeDiff ?? "off", root: true, always: true, allPaths: log.combinedAllPaths,
        realParents: log.fullDiff && !query.settings.simplifyMerges, follow: null,
      },
      nul: diff.nul, linePrefix: diff.linePrefix,
    });
  }

  /** Put the message and the patch into parts of their own. */
  private attach(name: BStr): void {
    const { boundary, inline } = this.o.attach!;
    const line = DASHES + boundary;
    const eightBit = "Content-Transfer-Encoding: 8bit\n";
    this.email.parts =
      `MIME-Version: 1.0\nContent-Type: multipart/mixed; boundary="${line}"\n\nThis is a multi-part message in MIME format.\n` +
      `--${line}\nContent-Type: text/plain; charset=UTF-8; format=fixed\n${eightBit}\n`;
    this.context.patchLead =
      `\n--${line}\nContent-Type: text/x-patch; name="${name}"\n${eightBit}` +
      `Content-Disposition: ${inline ? "inline" : "attachment"}; filename="${name}"\n\n`;
  }

  /** Open the place for one mail and fill it. */
  private deliver(name: BStr, write: (out: Output) => void): void {
    const { ctx } = this.c;
    if (this.target !== "directory") return write(this.context.out);
    const dir = this.o.directory;
    const shown = dir === null ? name : dir.endsWith("/") ? dir + name : `${dir}/${name}`;
    if (!this.o.quiet) ctx.out(shown + "\n");
    let fd: number;
    try {
      fd = ctx.fs.open(ctx.abs(shown), "w", 0o666);
    } catch (e) {
      ctx.stdout.flush();
      ctx.error(`cannot open patch file ${shown}: ${strerror(e)}`);
      throw fatal("failed to create output files");
    }
    const out = new FdOutput(ctx.fs, fd, false);
    try {
      write(out);
      out.flush();
    } finally {
      ctx.fs.close(fd);
    }
  }

  /** Make the directory for the mails. */
  prepareDirectory(): void {
    const { ctx } = this.c;
    const { directory } = this.o;
    if (this.target !== "directory" || directory === null) return;
    if (directory === "") throw fatal("could not create directory '': No such file or directory");
    try {
      mkdirs(ctx.fs, ctx.abs(directory));
    } catch (e) {
      if (!isErrno(e, "EEXIST")) throw fatal(`could not create directory '${directory}': ${strerror(e)}`);
    }
  }
}

const DASHES = "------------";

/** The one commit outside of the series that it grows from. */
function originOf(list: readonly WalkedCommit[]): Oid | null {
  const mine = new Set(list.map((c) => c.oid));
  const roots = new Set(list.flatMap((c) => c.shown).filter((p) => !mine.has(p)));
  const [origin] = roots;
  return roots.size === 1 ? origin! : null;
}
