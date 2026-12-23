import type { Context } from "../context.js";
import { splitLines, trimBytes, type BStr } from "../util/bytes.js";
import { CharsetError, convertText, decodeBase64, decodeQuoted, decodeWords } from "./words.js";
import { cleanSubject, collapseBlanks, isHeaderLine, isScissors, readAuthor, type Author } from "./headers.js";

/** Taking a mail apart into its author, subject, date, message and patch. */

export type QuotedCr = "nowarn" | "warn" | "strip";

export interface MailRules {
  /** Leave the subject as it is. */
  keepSubject: boolean;
  /** Only take away brackets that say PATCH. */
  keepBrackets: boolean;
  messageId: boolean;
  /** Encoding for headers and message, null for no conversion. */
  charset: BStr | null;
  scissors: boolean;
  inBodyHeaders: boolean;
  quotedCr: QuotedCr;
}

export interface Mail {
  author?: Author;
  subject?: BStr;
  date?: BStr;
  message: BStr;
  patch: BStr;
  /** Reading stopped early, after a message if there is something to tell. */
  failed: boolean;
  /** There was nothing to read. */
  empty?: boolean;
  /** Lines may have lost blanks at their ends on the way. */
  flowed?: boolean;
}

type Shown = "From" | "Subject" | "Date";
const SHOWN: readonly Shown[] = ["From", "Subject", "Date"];
type Headers = Partial<Record<Shown, BStr>>;

const isContinuation = (line: BStr | undefined): line is BStr => line !== undefined && (line[0] === " " || line[0] === "\t");
const trimRight = (s: BStr): BStr => s.replace(/[ \t\n\r]+$/, "");
const isPatchStart = (line: BStr): boolean => /^(?:diff -|Index: |---(?: (?![ \t\n\r])|[ \t\r]*\n))/.test(line);
const attribute = (value: BStr, name: string): BStr | null => {
  const at = value.toLowerCase().indexOf(`${name}=`);
  if (at < 0) return null;
  const rest = value.slice(at + name.length + 1);
  return /^"([^"]*)/.exec(rest)?.[1] ?? /^[^; \t]*/.exec(rest)![0];
};

class MailReader {
  private readonly lines: BStr[];
  private at = 0;
  private readonly headers: Headers = {};
  private readonly bodyHeaders: Headers = {};
  private messageId: BStr | null = null;

  private readonly boundaries: BStr[] = [];
  private encoding: "none" | "base64" | "quoted" = "none";
  private charset: BStr = "";
  private flowed = false;
  private joinTight = false;
  /** The start of a line whose rest is still to come. */
  private open = "";

  private message = "";
  private patch = "";
  private inPatch = false;
  /** Before the first line that is neither empty nor a header. */
  private atStart = true;
  /** An in-body header that may go on in the next line. */
  private pending: BStr | null = null;
  private quotedCrSeen = false;
  /** Something made no sense: the headers are read to their end, but nothing after them. */
  private failed = false;

  constructor(
    private readonly ctx: Context,
    text: BStr,
    private readonly rules: MailRules,
  ) {
    this.lines = splitLines(text.replace(/^[ \t\n\r]+/, ""));
  }

  read(): Mail {
    this.readHeaders(true);
    this.readBody();
    this.endPart();
    const mail: Mail = { message: this.message, patch: this.patch, failed: this.failed, flowed: this.flowed };
    for (const name of SHOWN) {
      // Headers in the text only count when a patch comes with it.
      let value = (this.inPatch ? this.bodyHeaders[name] : undefined) ?? this.headers[name];
      if (value === undefined) continue;
      const nul = value.indexOf("\0");
      if (nul >= 0) {
        this.ctx.error(`a NUL byte in '${name}' is not allowed.`);
        mail.failed = true;
        value = value.slice(0, nul);
      }
      if (name === "From") mail.author = readAuthor(value);
      else if (name === "Date") mail.date = collapseBlanks(value);
      else mail.subject = this.rules.keepSubject ? value : collapseBlanks(cleanSubject(value, this.rules.keepBrackets));
    }
    return mail;
  }

  /** Reads headers up to the line that ends them, which is the first of the text at the top but lost in a part. */
  private readHeaders(top: boolean): void {
    for (let last = ""; ; ) {
      const line = this.lines[this.at];
      if (line === undefined) {
        if (top) this.lines.push(last);
        return;
      }
      if (!isHeaderLine(line)) {
        if (top) this.lines[this.at] = `${trimRight(line)}\n`;
        else this.at++;
        return;
      }
      this.at++;
      let value = trimRight(line);
      while (isContinuation(this.lines[this.at])) value = trimRight(`${value} ${this.lines[this.at++]!.slice(1)}`);
      this.header(value, top);
      last = value;
    }
  }

  private header(line: BStr, top: boolean): void {
    const colon = line.indexOf(":");
    const name = line.slice(0, colon).toLowerCase();
    const value = trimBytes(line.slice(colon + 1));
    const shown = SHOWN.find((s) => s.toLowerCase() === name);
    if (shown) {
      if (top || this.headers[shown] === undefined) this.decodeInto(this.headers, shown, value);
    } else if (name === "content-type") this.contentType(this.decoded(value));
    else if (name === "content-transfer-encoding") {
      const kind = this.decoded(value).toLowerCase();
      this.encoding = kind.includes("base64") ? "base64" : kind.includes("quoted-printable") ? "quoted" : "none";
    } else if (name === "message-id") this.messageId = this.decoded(value);
  }

  /** What cannot be decoded stays as it is. */
  private decodeInto(headers: Headers, name: Shown, value: BStr): void {
    value = value.replace(/\0[^]*/, "");
    headers[name] = value;
    headers[name] = this.decoded(value);
  }

  private decoded(value: BStr): BStr {
    try {
      const r = decodeWords(value, this.rules.charset);
      if (r.text === null && !r.words) this.failed = true;
      return r.text ?? value;
    } catch (e) {
      return this.unreadable(e, value);
    }
  }

  private unreadable(e: unknown, text: BStr): BStr {
    if (!(e instanceof CharsetError)) throw e;
    this.ctx.error(e.message);
    this.failed = true;
    return text;
  }

  private contentType(value: BStr): void {
    const boundary = attribute(value, "boundary");
    if (boundary !== null && this.boundaries.push(`--${boundary}`) >= 5) {
      this.ctx.error("Too many boundaries to handle");
      this.failed = true;
    }
    this.charset = attribute(value, "charset") ?? "";
    this.flowed = attribute(value, "format")?.toLowerCase() === "flowed";
    this.joinTight = attribute(value, "delsp")?.toLowerCase() === "yes";
  }

  private readBody(): void {
    // The first line of a part is text, whatever it looks like.
    let first = this.boundaries.length > 0;
    if (first && !this.nextPart()) return;
    for (let line; (line = this.lines[this.at]) !== undefined; ) {
      if (!first && this.boundaries.length && line.startsWith(this.boundaries.at(-1)!)) {
        this.flush();
        if (!this.boundary()) return;
        first = true;
        continue;
      }
      first = false;
      this.at++;
      this.bodyLine(line);
      if (this.failed) break;
    }
    this.flush();
    if (this.pending !== null) this.takePending();
  }

  /** Goes to the next boundary and starts what comes after it. */
  private nextPart(): boolean {
    const boundary = this.boundaries.at(-1)!;
    while (this.at < this.lines.length && !this.lines[this.at]!.startsWith(boundary)) this.at++;
    return this.at < this.lines.length && this.boundary();
  }

  /** At a boundary: starts the next part, if there is one. */
  private boundary(): boolean {
    this.endPart();
    let ended = false;
    for (let boundary; (boundary = this.boundaries.at(-1)!) && this.lines[this.at]?.startsWith(`${boundary}--`); ) {
      ended = true;
      this.at++;
      this.boundaries.pop();
      const outer = this.boundaries.at(-1);
      while (outer && this.at < this.lines.length && !this.lines[this.at]!.startsWith(outer)) this.at++;
    }
    if (ended) this.text("\n");
    if (!this.boundaries.length || this.at >= this.lines.length) return false;
    this.at++;
    this.encoding = "none";
    this.charset = "";
    this.readHeaders(false);
    return true;
  }

  private endPart(): void {
    if (this.quotedCrSeen && this.rules.quotedCr === "warn") this.ctx.warning("quoted CRLF detected");
    this.quotedCrSeen = false;
  }

  private flush(): void {
    const rest = this.open;
    this.open = "";
    if (rest) this.text(rest);
  }

  private bodyLine(line: BStr): void {
    if (this.encoding === "none") return this.decodedLine(line);
    const text = this.open + (this.encoding === "base64" ? decodeBase64(line) : decodeQuoted(line, false));
    this.open = "";
    for (const part of splitLines(text)) {
      if (part.endsWith("\n")) this.decodedLine(part);
      else this.open += part;
    }
  }

  private decodedLine(line: BStr): void {
    if (this.flowed) this.flowedLine(line);
    else this.text(this.quotedCr(line));
  }

  private quotedCr(line: BStr): BStr {
    if (!line.endsWith("\r\n")) return line;
    if (this.rules.quotedCr === "strip") return `${line.slice(0, -2)}\n`;
    this.quotedCrSeen = true;
    return line;
  }

  private flowedLine(line: BStr): void {
    // The mark before a signature stands alone.
    if (/^-- (?:\r?\n)?$/.test(line)) {
      this.flush();
      return this.text(line);
    }
    if (line[0] === " ") line = line.slice(1);
    const text = line.replace(/\r?\n$/, "");
    if (text.endsWith(" ")) {
      this.open += this.joinTight ? text.slice(0, -1) : text;
      return;
    }
    const whole = this.open + line;
    this.open = "";
    this.text(whole);
  }

  /** A line in its final form, for the message or the patch. */
  private text(line: BStr): void {
    if (this.inPatch) {
      this.patch += line;
      return;
    }
    if (this.atStart) {
      if (this.bodyHeader(line)) return;
      this.atStart = false;
    }
    try {
      line = convertText(line, this.charset, this.rules.charset);
    } catch (e) {
      this.unreadable(e, line);
      return;
    }
    if (this.rules.scissors && isScissors(line)) {
      this.message = "";
      this.atStart = true;
      for (const name of SHOWN) delete this.bodyHeaders[name];
      return;
    }
    if (isPatchStart(line)) {
      if (this.rules.messageId && this.messageId !== null) this.message += `Message-ID: ${this.messageId}\n`;
      this.inPatch = true;
      this.patch = line;
      return;
    }
    this.message += line;
  }

  /** Whether a line still belongs to what comes before the text: empty lines and headers. */
  private bodyHeader(line: BStr): boolean {
    if (this.pending !== null) {
      if (isContinuation(line)) {
        this.pending = this.pending.replace(/\n$/, "") + line;
        return true;
      }
      this.takePending();
      if (line === "\n") this.atStart = false;
    }
    if (line === "\n") return true;
    if (!this.rules.inBodyHeaders) return false;
    if (/^>From [0-9a-f]{40} Mon Sep 17 00:00:00 2001\n?$/.test(line)) return true;
    if (/^\[PATCH\][ \t\n\r]/.test(line)) {
      this.bodyHeaders.Subject = line;
      return true;
    }
    const name = /^(from|subject|date):/i.exec(line)?.[1]?.toLowerCase();
    const shown = SHOWN.find((s) => s.toLowerCase() === name);
    if (!shown || this.bodyHeaders[shown] !== undefined) return false;
    this.pending = line;
    return true;
  }

  private takePending(): void {
    const line = this.pending!;
    this.pending = null;
    const colon = line.indexOf(":");
    const shown = SHOWN.find((s) => s.toLowerCase() === line.slice(0, colon).toLowerCase())!;
    this.decodeInto(this.bodyHeaders, shown, line.slice(colon + 1).replace(/^[ \t\n\r]+/, ""));
  }
}

/** `patchFile` is what an empty mail is called in the message about it. */
export function readMail(ctx: Context, text: BStr, rules: MailRules, patchFile: BStr): Mail {
  if (trimBytes(text) === "") {
    ctx.error(`empty patch: '${patchFile}'`);
    return { message: "", patch: "", failed: true, empty: true };
  }
  return new MailReader(ctx, text, rules).read();
}

/** What is known about a mail as "Name: value" lines, with an empty line at the end. */
export function mailInfoText(mail: Mail): BStr {
  let out = "";
  if (mail.author) out += `Author: ${mail.author.name}\nEmail: ${mail.author.email}\n`;
  if (mail.subject !== undefined) out += mail.subject.split("\n").map((l) => `Subject: ${l}\n`).join("");
  if (mail.date !== undefined) out += `Date: ${mail.date}\n`;
  return `${out}\n`;
}
