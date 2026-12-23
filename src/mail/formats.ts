import type { Context } from "../context.js";
import { bin, trimBytes, unbin, type BStr } from "../util/bytes.js";
import { DATE_NORMAL, formatDate } from "../util/date.js";
import { fatal, strerror } from "../util/errors.js";
import { isDirectory } from "../util/fsutil.js";
import { MailSplitter } from "./mailbox.js";

/** Patches as mail programs and other tools write them. */

export type PatchFormat = "mbox" | "mboxrd" | "stgit" | "stgit-series" | "hg";

export const isPatchFormat = (v: string): v is PatchFormat => ["mbox", "mboxrd", "stgit", "stgit-series", "hg"].includes(v);

const SERIES = "# This series applies on GIT commit";
const HEADER = /^(?:[!-9;-~]+:|[ \t])/;

/** Look at the first file to find out what it is. Null when nothing fits. */
export function detectFormat(ctx: Context, path: BStr | undefined): PatchFormat | null {
  if (path === undefined || path === "-" || isDirectory(ctx.fs, ctx.abs(path))) return "mbox";
  let text: BStr;
  try {
    text = bin(ctx.fs.readFile(ctx.abs(path)));
  } catch (e) {
    throw fatal(`could not open '${path}' for reading: ${strerror(e)}`);
  }
  const lines = text.split("\n").map((l) => l.replace(/\r$/, ""));
  while (lines.length && trimBytes(lines[0]!) === "") lines.shift();
  const [first = "", second, third = ""] = lines;
  if (/^From:? /.test(first)) return "mbox";
  if (first.startsWith(SERIES)) return "stgit-series";
  if (first === "# HG changeset patch") return "hg";
  if (second === "" && /^(?:From|Author|Date):/.test(third)) return "stgit";
  const end = lines.findIndex((l) => l === "");
  return first !== "" && lines.slice(0, end < 0 ? undefined : end).every((l) => HEADER.test(l)) ? "mbox" : null;
}

export interface SplitRequest {
  paths: readonly BStr[];
  format: PatchFormat;
  keepCr: boolean;
  /** Gets the mails one by one. */
  take: (mail: BStr) => void;
}

/** Read all patches as mails. False, after a message, when that fails. */
export function readPatches(ctx: Context, r: SplitRequest): boolean {
  const { format, paths } = r;
  if (format === "mbox" || format === "mboxrd") {
    const splitter = new MailSplitter(ctx, { bare: true, keepCr: r.keepCr, mboxrd: format === "mboxrd" }, r.take);
    return (paths.length ? paths : ["-"]).every((p) => splitter.input(p));
  }
  if (format === "stgit-series") {
    if (paths.length !== 1) {
      ctx.error("Only one StGIT patch series can be applied at once");
      return false;
    }
    const [series] = paths as [BStr];
    const dir = series.includes("/") ? series.slice(0, series.lastIndexOf("/")) : ".";
    const text = open(ctx, series);
    if (text === null) return false;
    const names = text.replace(/\n$/, "").split("\n").filter((l) => !l.startsWith("#"));
    return convert(ctx, text === "" ? [] : names.map((n) => `${dir}/${n}`), stgitMail, r.take);
  }
  return convert(ctx, paths, format === "hg" ? (t) => hgMail(ctx, t) : stgitMail, r.take);
}

function open(ctx: Context, path: BStr): BStr | null {
  try {
    return bin(ctx.fs.readFile(ctx.abs(path)));
  } catch (e) {
    ctx.error(`could not open '${path}' for reading: ${strerror(e)}`);
    return null;
  }
}

function convert(ctx: Context, paths: readonly BStr[], toMail: (text: BStr) => BStr | null, take: (mail: BStr) => void): boolean {
  for (const path of paths.length ? paths : ["-"]) {
    const text = path === "-" ? bin(ctx.stdin.readAll()) : open(ctx, path);
    if (text === null) return false;
    const mail = toMail(text);
    if (mail === null) {
      ctx.error(`could not parse patch '${path}'`);
      return false;
    }
    take(mail);
  }
  return true;
}

/** Goes over the lines of a text as long as `use` takes them. Returns the rest. */
function eachLine(text: BStr, use: (line: BStr) => boolean): BStr {
  let at = 0;
  while (at < text.length) {
    const nl = text.indexOf("\n", at);
    const end = nl < 0 ? text.length : nl;
    if (!use(text.slice(at, end))) break;
    at = end + 1;
  }
  return text.slice(at);
}

/** A title, lines with the author and date, and the description. */
function stgitMail(text: BStr): BStr {
  let head = "";
  let titled = false;
  const body = eachLine(text, (line) => {
    if (trimBytes(line) === "") return true;
    if (/^(?:From|Date)/.test(line)) head += `${line}\n`;
    else if (line.startsWith("Author:")) head += `From:${line.slice(7)}\n`;
    else if (titled) return false;
    else {
      head += `Subject: ${line}\n`;
      titled = true;
    }
    return true;
  });
  return join(head, body);
}

function join(head: BStr, body: BStr): BStr {
  if (body === "") return head;
  return `${head}\n${body.includes("\n") ? body : `${body}\n`}`;
}

/** Comment lines with the author and date, and the message. Null when the date makes no sense. */
function hgMail(ctx: Context, text: BStr): BStr | null {
  let head = "";
  let good = true;
  const body = eachLine(text, (line) => {
    if (line.startsWith("# User ")) head += `From: ${line.slice(7)}\n`;
    else if (line.startsWith("# Date ")) {
      const m = /^(\d+) ([+-]?\d+)$/.exec(line.slice(7));
      if (!m) {
        ctx.error("invalid Date line");
        return (good = false);
      }
      const west = Number(m[2]);
      const tz = Math.trunc(-west / 60) || 0;
      head += `Date: ${formatDate({ time: Number(m[1]), tz }, { ...DATE_NORMAL, type: "rfc" }, ctx.clock)}\n`;
    } else return line.startsWith("# ");
    return true;
  });
  if (!good) return null;
  return join(head, body);
}

/** Write mails into numbered files. Returns how many there were, or null after a failure. */
export function splitPatches(ctx: Context, dir: BStr, r: Omit<SplitRequest, "take">): number | null {
  let nr = 0;
  const good = readPatches(ctx, { ...r, take: (mail) => ctx.fs.writeFile(`${dir}/${mailName(++nr)}`, unbin(mail)) });
  return good ? nr : null;
}

export const mailName = (nr: number): BStr => String(nr).padStart(4, "0");
