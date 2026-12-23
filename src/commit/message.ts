import type { ConfigEntry } from "../config/config.js";
import { missingValue, where } from "../config/config.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { fatal, GitError } from "../util/errors.js";

/** Lines without trailing blanks, runs of empty lines folded into one, none at the ends. */
export function stripSpace(text: BStr, commentPrefix: BStr | null = null): BStr {
  let out = "";
  let gap = false;
  let at = 0;
  while (at < text.length) {
    let nl = text.indexOf("\n", at);
    if (nl < 0) nl = text.length;
    let end = nl;
    if (commentPrefix !== null && commentPrefix !== "" && text.startsWith(commentPrefix, at) && at + commentPrefix.length <= nl) {
      at = nl + 1;
      continue;
    }
    while (end > at && isBlank(text.charCodeAt(end - 1))) end--;
    if (end === at) gap = true;
    else {
      if (gap && out !== "") out += "\n";
      gap = false;
      out += text.slice(at, end) + "\n";
    }
    at = nl + 1;
  }
  return out;
}
const isBlank = (c: number): boolean => c === 32 || c === 9 || c === 13 || c === 10;

/** Put the comment prefix before every line; empty lines and lines starting with a tab get no extra space. */
export function commentLines(text: BStr, prefix: BStr): BStr {
  if (text === "") return "";
  const body = text.endsWith("\n") ? text.slice(0, -1) : text;
  return body.split("\n").map((l) => `${prefix}${l === "" || l[0] === "\t" ? "" : " "}${l}\n`).join("");
}

export type Cleanup = "strip" | "whitespace" | "verbatim" | "scissors";

export const SCISSORS = "------------------------ >8 ------------------------";
/** Text put before anything that must not end up in the message. */
export function scissorsNotice(prefix: BStr): BStr {
  return commentLines(`${SCISSORS}\nDo not modify or remove the line above.\nEverything below it will be ignored.\n`, prefix);
}

/** Drop the scissors line and what follows. */
export function cutAtScissors(text: BStr, prefix: BStr): BStr {
  const mark = `${prefix} ${SCISSORS}\n`;
  if (text.startsWith(mark)) return "";
  const i = text.indexOf("\n" + mark);
  return i < 0 ? text : text.slice(0, i + 1);
}

/** Clean a commit or tag message the way --cleanup says. */
export function cleanupMessage(text: BStr, how: Cleanup, commentPrefix: BStr = "#"): BStr {
  if (how === "verbatim") return text;
  if (how === "scissors") text = cutAtScissors(text, commentPrefix);
  return stripSpace(text, how === "strip" ? commentPrefix : null);
}

/** Value of --cleanup and commit.cleanup. `edited` settles "default"; scissors only count when an editor shows them. */
export function cleanupMode(value: BStr | null, edited: boolean): Cleanup {
  switch (value) {
    case null:
    case "default": return edited ? "strip" : "whitespace";
    case "verbatim": case "whitespace": case "strip": return value;
    case "scissors": return edited ? "scissors" : "whitespace";
    default: throw fatal(`Invalid cleanup mode ${value}`, "INVALID_ARGUMENT");
  }
}

/** A repository, or the settings that count outside of one. */
type Configured = Pick<Repository, "ctx" | "config">;

function lastCommentEntry(repo: Configured | null): ConfigEntry | null {
  if (!repo) return null;
  const c = repo.config;
  const a = c.entry("core.commentchar");
  const b = c.entry("core.commentstring");
  if (!a || !b) return a ?? b;
  return c.entries.lastIndexOf(a) > c.entries.lastIndexOf(b) ? a : b;
}

/** core.commentChar or core.commentString, whichever comes last; "auto" is "#" here. */
export function commentPrefix(repo: Configured | null): BStr {
  const e = lastCommentEntry(repo);
  if (!e) return "#";
  if (e.value === null) throw missingValue(e);
  if (e.value.toLowerCase() === "auto") return "#";
  let why = "";
  if (e.value === "") why = "must have at least one character";
  else if (e.value.includes("\n")) why = "cannot contain newline";
  if (why) {
    repo!.ctx.error(`${e.key} ${why}`);
    throw badVariable(e);
  }
  return e.value;
}
export function commentIsAuto(repo: Repository): boolean {
  return lastCommentEntry(repo)?.value?.toLowerCase() === "auto";
}

/** Pick a comment character that starts no line of the message, for core.commentChar=auto. */
export function chooseComment(text: BStr): BStr {
  const free = new Set("#;@!$%^&|:");
  if (!text.includes("\n#") && text[0] !== "#") return "#";
  for (const l of text.split("\n")) free.delete(l.trimStart()[0] ?? "");
  const [first] = free;
  if (first === undefined) throw fatal("unable to select a comment character that is not used\nin the current commit message");
  return first;
}

export function badVariable(e: ConfigEntry): GitError {
  return e.origin === "command line"
    ? fatal(`unable to parse '${e.key}' from command-line config`, "CONFIG_INVALID")
    : fatal(`bad config variable '${e.key}'${where(e).replace(/ in file (.*)$/s, " in file '$1'")} at line ${e.line}`, "CONFIG_INVALID");
}
