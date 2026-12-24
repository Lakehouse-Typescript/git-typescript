import type { Context } from "../context.js";
import { isBlankLine } from "../diff/whitespace.js";
import type { BStr } from "../util/bytes.js";
import { bin, splitLines } from "../util/bytes.js";
import { isMissing, strerror } from "../util/errors.js";

/** Taking mailboxes apart into messages. */

export interface SplitRules {
  /** A file that does not start with a "From " line is one message. */
  bare: boolean;
  keepCr: boolean;
  /** Take back the ">" put before lines that look like the start of a message. */
  mboxrd: boolean;
}

/** Whether a line starts a message: "From" somebody, with a time and a year after 1990. */
export function isFromLine(line: BStr): boolean {
  if (!line.startsWith("From ") || line.length < 20) return false;
  const colon = line.lastIndexOf(":");
  if (colon < 9 || !/^\d.\d\d:\d\d/.test(line.slice(colon - 4, colon + 3))) return false;
  const year = /^[ \t\n\v\f\r]*\+?(\d+)/.exec(line.slice(colon + 3));
  return year !== null && Number(year[1]) > 90;
}

function cleaned(line: BStr, rules: SplitRules): BStr {
  if (!rules.keepCr && line.endsWith("\r\n")) line = `${line.slice(0, -2)}\n`;
  return rules.mboxrd && /^>+From /.test(line) ? line.slice(1) : line;
}

/** The messages in a file; a string says what is wrong with it. */
export function splitMbox(text: BStr, rules: SplitRules): BStr[] | "empty" | "corrupt" {
  const start = text.search(/[^ \t\n\v\f\r]/);
  if (start < 0) return "empty";
  const lines = splitLines(text.slice(start));
  const bare = !isFromLine(lines[0]!);
  if (bare && !rules.bare) return "corrupt";
  const messages: BStr[] = [];
  let message = "";
  lines.forEach((line, i) => {
    if (i > 0 && !bare && isFromLine(line)) {
      messages.push(message);
      message = "";
    }
    message += cleaned(line, rules);
  });
  messages.push(message);
  return messages;
}

/** File names with their numbers in numeric order. */
function compareNames(a: BStr, b: BStr): number {
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const [m, n] = [/^\d+/.exec(a.slice(i)), /^\d+/.exec(b.slice(j))];
    if (m && n) {
      const d = Number(m[0]) - Number(n[0]);
      if (d) return d;
      i += m[0].length;
      j += n[0].length;
    } else {
      const d = a.charCodeAt(i++) - b.charCodeAt(j++);
      if (d) return d;
    }
  }
  return a.length - i - (b.length - j);
}

/** Files of a Maildir in the order of their names, or null after a message. */
function maildirFiles(ctx: Context, dir: BStr): BStr[] | null {
  const files: BStr[] = [];
  for (const sub of ["cur", "new"]) {
    try {
      for (const e of ctx.fs.readdir(ctx.abs(`${dir}/${sub}`))) if (!e.name.startsWith(".")) files.push(`${sub}/${e.name}`);
    } catch (e) {
      if (isMissing(e) && ctx.fs.stat(ctx.abs(`${dir}/${sub}`)) === null) continue;
      ctx.error(`cannot opendir ${dir}/${sub}: ${strerror(e)}`);
      return null;
    }
  }
  return files.sort(compareNames);
}

/** Splits inputs one after the other and hands over each message; false after a message when one is no good. */
export class MailSplitter {
  constructor(
    private readonly ctx: Context,
    private readonly rules: SplitRules,
    private readonly take: (message: BStr) => void,
  ) {}

  /** "-" is the standard input. */
  input(path: BStr): boolean {
    const { ctx } = this;
    if (path === "-") {
      const text = bin(ctx.stdin.readAll());
      return isBlankLine(text) || this.mbox("stdin", text);
    }
    let st;
    try {
      st = ctx.fs.stat(ctx.abs(path));
      if (!st) throw { code: "ENOENT" };
    } catch (e) {
      return ctx.error(`cannot stat ${path}: ${strerror(e)}`), false;
    }
    if ((st.mode & 0o170000) === 0o040000) return this.maildir(path);
    let text: BStr;
    try {
      text = bin(ctx.fs.readFile(ctx.abs(path)));
    } catch (e) {
      ctx.error(`cannot open mbox ${path}: ${strerror(e)}`);
      return this.failed(path);
    }
    return this.mbox(path, text);
  }

  private failed(path: BStr): false {
    this.ctx.error(`cannot split patches from ${path}`);
    return false;
  }

  private mbox(path: BStr, text: BStr): boolean {
    const r = splitMbox(text, this.rules);
    if (r === "corrupt") {
      this.ctx.err("corrupt mailbox\n");
      return false;
    }
    if (r === "empty") {
      this.ctx.error(`empty mbox: '${path}'`);
      return this.failed(path);
    }
    for (const m of r) this.take(m);
    return true;
  }

  private maildir(path: BStr): boolean {
    const files = maildirFiles(this.ctx, path);
    if (!files) return this.failed(path);
    for (const name of files) {
      const file = `${path}/${name}`;
      let text: BStr;
      try {
        text = bin(this.ctx.fs.readFile(this.ctx.abs(file)));
      } catch (e) {
        this.ctx.error(`cannot open mail ${file}: ${strerror(e)}`);
        return this.failed(path);
      }
      if (text === "") {
        this.ctx.error(`cannot read mail ${file}: Success`);
        return this.failed(path);
      }
      this.take(splitLines(text).map((l) => cleaned(l, this.rules)).join(""));
    }
    return true;
  }
}
