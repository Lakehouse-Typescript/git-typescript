import type { Options } from "../cli/options.js";
import { missingValue, parseBool, type Config } from "../config/config.js";
import type { Context } from "../context.js";
import { splitIdent, type SplitIdent } from "../ident.js";
import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { revisions } from "../revision/parse.js";
import { bin, type BStr } from "../util/bytes.js";
import { ExitError, fatal, strerror } from "../util/errors.js";
import { resolve } from "../util/paths.js";
import { FULL_VERSION } from "../version.js";

/** Options and settings of `git format-patch` that are not about commits or changes. */

export type Threading = "none" | "shallow" | "deep";
export type CoverText = "message" | "subject" | "auto" | "none";

export interface Attachment {
  boundary: BStr;
  inline: boolean;
}

export class SeriesOptions {
  /** null: when there is more than one. */
  numbered: boolean | null = null;
  numberedByOption = false;
  signOff = false;
  stdout = false;
  /** "auto": when there is more than one patch. */
  cover: boolean | "auto" | null = null;
  commitList: BStr | null = null;
  numberedFiles = false;
  suffix: BStr = ".patch";
  startNumber = -1;
  reroll: BStr | null = null;
  maxName = 64;
  rfc: BStr | null = null;
  coverText: CoverText = "message";
  descriptionFile: { path: BStr; shown: BStr } | null = null;
  subjectPrefix: BStr = "PATCH";
  prefixGiven = false;
  directory: BStr | null = null;
  keepSubject = false;
  binary = true;
  zeroCommit = false;
  skipUpstream = false;
  patchOnly = false;
  headers: BStr[] = [];
  to: BStr[] = [];
  cc: BStr[] = [];
  from: SplitIdent | null = null;
  replyTo: BStr | null = null;
  attach: Attachment | null = null;
  threading: Threading = "none";
  /** null: nothing below the patch. */
  signature: BStr | null = FULL_VERSION;
  base: BStr | "auto" | "try" | null = null;
  quiet = false;
  progress = false;
  interdiff: Oid | null = null;
  rangeDiff: BStr | null = null;
  rangeDiffNotes: BStr[] | null = null;
  creationFactor: number | null = null;
  forceInBodyFrom = false;
  mboxrd = false;

  private readonly ctx: Context;
  private signatureFile: BStr | null = null;
  private signatureGiven = false;

  constructor(readonly repo: Repository) {
    this.ctx = repo.ctx;
    this.load(repo.config);
  }

  private load(c: Config): void {
    const text = (key: BStr): BStr | null => {
      const e = c.entry(key);
      if (e?.value === null) throw missingValue(e);
      return e ? e.value : null;
    };
    const word = (key: BStr): BStr | undefined => c.entry(key)?.value?.toLowerCase();
    text("format.pretty");
    for (const h of c.all("format.headers")) {
      if (h.value === null) throw fatal("format.headers without value", "CONFIG_INVALID");
      this.addHeader(h.value);
    }
    this.suffix = text("format.suffix") ?? this.suffix;
    this.to.push(...c.list("format.to"));
    this.cc.push(...c.list("format.cc"));
    this.subjectPrefix = text("format.subjectprefix") ?? this.subjectPrefix;
    if (word("format.numbered") !== "auto") this.numbered = c.bool("format.numbered");
    const attach = c.entry("format.attach");
    if (attach && attach.value !== "") this.attach = { boundary: attach.value ?? FULL_VERSION, inline: false };
    const thread = c.entry("format.thread");
    if (thread?.value === "deep" || thread?.value === "shallow") this.threading = thread.value;
    else if (thread) this.threading = c.bool("format.thread") ? "shallow" : "none";
    this.signOff = c.bool("format.signoff", false);
    const signature = text("format.signature");
    this.signatureFile = c.path("format.signaturefile", this.ctx);
    if (signature !== null) this.signature = signature;
    else if (this.signatureFile !== null) this.readSignature(this.signatureFile && resolve(this.repo.top, this.signatureFile), this.signatureFile);
    this.cover = word("format.coverletter") === "auto" ? "auto" : c.bool("format.coverletter");
    this.directory = text("format.outputdirectory");
    if (word("format.useautobase") === "whenable") this.base = "try";
    else if (c.bool("format.useautobase", false)) this.base = "auto";
    const from = c.entry("format.from");
    if (from) {
      const on = parseBool(from.value);
      if (on) this.from = this.self();
      else if (on === null) this.fromSetting = from.value;
    }
    this.forceInBodyFrom = c.bool("format.forceinbodyfrom", false);
    const mode = c.entry("format.coverfromdescription")?.value;
    if (mode != null) this.coverText = coverText(mode);
    this.maxName = c.int("format.filenamemaxlength", this.maxName);
    this.commitList = text("format.commitlistformat");
    this.mboxrd = c.bool("format.mboxrd", false);
  }

  private self(): SplitIdent {
    return { ...this.repo.ident("committer"), rawDate: "" };
  }

  private addHeader(line: BStr): void {
    const h = line.replace(/\n+$/, "");
    const m = /^(to|cc): (.*)$/is.exec(h);
    if (m) (m[1]!.toLowerCase() === "to" ? this.to : this.cc).push(m[2]!);
    else this.headers.push(h);
  }

  private readSignature(path: BStr, shown: BStr): void {
    try {
      this.signature = bin(this.ctx.fs.readFile(path));
    } catch (e) {
      throw fatal(`unable to read signature file '${shown}': ${strerror(e)}`);
    }
  }

  declare(o: Options): Options {
    const { ctx } = this;
    const list = (which: "to" | "cc") => (v: BStr | null): void => void (v === null ? (this[which] = []) : this[which].push(v));
    return o
      .bool("n,numbered", "use [PATCH n/m] even with a single patch", (v) => {
        this.numbered = v;
        this.numberedByOption = v;
      })
      .flag("N,no-numbered", "use [PATCH] even with multiple patches", () => {
        this.numbered = this.numberedByOption = false;
      })
      .bool("s,signoff", "add a Signed-off-by trailer", (v) => (this.signOff = v))
      .bool("stdout", "print patches to standard out", (v) => (this.stdout = v))
      .bool("cover-letter", "generate a cover letter", (v) => {
        this.cover = v;
        this.coverGiven = true;
      })
      .str("commit-list-format", "format-spec", "format spec used for the commit list in the cover letter", (v) => {
        if (v === null) return;
        this.commitList = v;
        this.listGiven = true;
      })
      .bool("numbered-files", "use simple number sequence for output file names", (v) => (this.numberedFiles = v))
      .str("suffix", "sfx", "use <sfx> instead of '.patch'", (v) => (this.suffix = v ?? ".patch"))
      .int("start-number", "n", "start numbering patches at <n> instead of 1", (v) => (this.startNumber = v))
      .str("v,reroll-count", "reroll-count", "mark the series as Nth re-roll", (v) => (this.reroll = v))
      .int("filename-max-length", "n", "max length of output filename", (v) => (this.maxName = v))
      .opt("rfc", "rfc", "add <rfc> (default 'RFC') before 'PATCH'", (v, off) => (this.rfc = off ? null : (v ?? "RFC")))
      .str("cover-from-description", "cover-from-description-mode", "generate parts of a cover letter based on a branch's description", (v) => (this.coverText = v === null ? "message" : coverText(v)))
      .str("description-file", "file", "use branch description from file", (v) => (this.descriptionFile = v === null ? null : { path: ctx.abs(v), shown: v }))
      .str("subject-prefix", "prefix", "use [<prefix>] instead of [PATCH]", (v) => {
        this.subjectPrefix = v!;
        this.prefixGiven = true;
      }, { noNeg: true })
      .str("o,output-directory", "dir", "store resulting files in <dir>", (v) => {
        if (this.directoryGiven) throw fatal("two output directories?");
        this.directoryGiven = true;
        this.directory = v;
      }, { noNeg: true })
      .flag("k,keep-subject", "don't strip/add [PATCH]", () => (this.keepSubject = true))
      .bool("no-binary", "don't output binary diffs", (v) => (this.binary = !v))
      .bool("zero-commit", "output all-zero hash in From header", (v) => (this.zeroCommit = v))
      .bool("ignore-if-in-upstream", "don't include a patch matching a commit upstream", (v) => (this.skipUpstream = v))
      .flag("p,no-stat", "show patch format instead of default (patch + stat)", () => (this.patchOnly = true))
      .group("Messaging")
      .str("add-header", "header", "add email header", (v) => {
        if (v !== null) return this.addHeader(v);
        this.headers = [];
        this.to = [];
        this.cc = [];
      })
      .str("to", "email", "add To: header", list("to"))
      .str("cc", "email", "add Cc: header", list("cc"))
      .opt("from", "ident", "set From address to <ident> (or committer ident if absent)", (v, off) => {
        this.from = off ? null : v === null ? this.self() : sender(v);
        this.fromSetting = null;
      })
      .str("in-reply-to", "message-id", "make first mail a reply to <message-id>", (v) => (this.replyTo = v))
      .opt("attach", "boundary", "attach the patch", (v, off) => (this.attach = off ? null : { boundary: v ?? FULL_VERSION, inline: false }))
      .opt("inline", "boundary", "inline the patch", (v) => (this.attach = { boundary: v ?? FULL_VERSION, inline: true }), { noNeg: true })
      .opt("thread", "style", "enable message threading, styles: shallow, deep", (v, off) => {
        if (v !== null && v !== "shallow" && v !== "deep") throw new ExitError(129);
        this.threading = off ? "none" : (v ?? "shallow");
      })
      .str("signature", "signature", "add a signature", (v) => {
        this.signature = v;
        this.signatureGiven = true;
      })
      .call("base", "base-commit", "add prerequisite tree info to the patch series", (v, off) => (this.base = off ? null : v))
      .str("signature-file", "file", "add a signature from a file", (v) => (this.signatureOption = v))
      .bool("q,quiet", "don't print the patch filenames", (v) => (this.quiet = v))
      .bool("progress", "show progress while generating patches", (v) => (this.progress = v))
      .str("interdiff", "rev", "show changes against <rev> in cover letter or single patch", (v) => {
        this.interdiff = v === null ? null : (revisions(this.repo).find(v)?.oid ?? null);
        if (v !== null && this.interdiff === null) throw o.fail(`malformed object name '${v}'`);
      })
      .str("range-diff", "refspec", "show changes against <refspec> in cover letter or single patch", (v) => (this.rangeDiff = v))
      .str("range-diff-notes", "note", "override notes behavior for the range diff", (v) => {
        if (v === null) this.rangeDiffNotes = [];
        else (this.rangeDiffNotes ??= []).push(v);
      })
      .int("creation-factor", "n", "percentage by which creation is weighted", (v) => (this.creationFactor = v === -1 ? null : v))
      .bool("force-in-body-from", "show in-body From: even if identical to the e-mail header", (v) => (this.forceInBodyFrom = v));
  }
  /** The sender from the settings, as long as no option names another one. */
  private fromSetting: BStr | null = null;
  private directoryGiven = false;
  private coverGiven = false;
  private listGiven = false;
  private signatureOption: BStr | null = null;

  /** Check what was given and settle what follows from it. */
  finish(): void {
    if (this.fromSetting !== null) this.from = sender(this.fromSetting);
    if (this.numbered && this.keepSubject && this.numberedByOption) throw together("-n", "-k");
    if (this.keepSubject && (this.prefixGiven || this.rfc)) throw together("--subject-prefix/--rfc", "-k");
    if (this.signatureOption !== null && !this.signatureGiven) this.readSignature(this.ctx.abs(this.signatureOption), this.signatureOption);
    if (this.listGiven && !this.coverGiven) this.cover = true;
  }

  /** Where the mails go. */
  target(outputFile: boolean): "stdout" | "file" | "directory" {
    if (this.stdout && outputFile) throw together("--stdout", "--output");
    if (this.directoryGiven && (this.stdout || outputFile)) throw together(outputFile ? "--output" : "--stdout", "--output-directory");
    return this.stdout ? "stdout" : outputFile ? "file" : "directory";
  }

  get subjectTag(): BStr {
    const parts = [this.subjectPrefix];
    if (this.rfc?.startsWith("-")) parts.push(this.rfc.slice(1));
    else if (this.rfc) parts.unshift(this.rfc);
    if (this.reroll !== null) parts.push(`v${this.reroll}`);
    return parts.join(" ");
  }
}

const together = (a: string, b: string): Error => fatal(`options '${a}' and '${b}' cannot be used together`, "INVALID_ARGUMENT");

function sender(v: BStr): SplitIdent {
  const id = splitIdent(v);
  if (!id) throw fatal(`invalid ident line: ${v}`);
  return id;
}

function coverText(v: BStr): CoverText {
  if (v === "default" || v === "message") return "message";
  if (v === "subject" || v === "auto" || v === "none") return v;
  throw fatal(`${v}: invalid cover from description mode`);
}
