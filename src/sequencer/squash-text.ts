import { commentLines } from "../commit/message.js";
import type { BStr } from "../util/bytes.js";

/** What the editor shows when several messages become one. */

export const MARKER = /^(fixup|squash|amend)!/;

/** Blank lines at the start of a message. */
const BLANK = /^(?:[ \t\r\f\v]*\n)+/;
export const withoutBlankStart = (message: BStr): BStr => message.replace(BLANK, "");

export class SquashText {
  constructor(private readonly prefix: BStr) {}

  heading(text: string): BStr {
    return `${this.prefix} ${text}\n`;
  }
  combination(count: number): BStr {
    return this.heading(`This is a combination of ${count} commits.`);
  }
  kept(n: number): BStr {
    return this.heading(n === 1 ? "This is the 1st commit message:" : `This is the commit message #${n}:`);
  }
  skipped(n: number): BStr {
    return this.heading(n === 1 ? "The 1st commit message will be skipped:" : `The commit message #${n} will be skipped:`);
  }
  comment(text: BStr): BStr {
    return text.split("\n").map((l, i, all) => (i === all.length - 1 && l === "" ? "" : commentLines(l === "" ? "\n" : l, this.prefix).slice(0, -1))).join("\n");
  }
  /** Turn the first paragraph into a comment when it only says what the commit is for. */
  commentPurpose(message: BStr, any: boolean): BStr {
    const { subject } = purpose(message, any);
    return subject === "" ? message : this.comment(subject) + message.slice(subject.length);
  }
}

/** Split off what the first paragraph says about the commit it belongs to; with `any` for all markers, else only for amend!. */
export function purpose(message: BStr, any: boolean): { subject: BStr; rest: BStr } {
  const kind = MARKER.exec(message)?.[1];
  if (kind === undefined || !(any || kind === "amend")) return { subject: "", rest: message };
  const end = message.search(/\n[ \t\r\f\v]*(?:\n|$)/);
  const subject = end < 0 ? message : message.slice(0, end);
  return { subject, rest: withoutBlankStart(message.slice(subject.length)) };
}
