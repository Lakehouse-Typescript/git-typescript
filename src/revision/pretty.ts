import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import type { DateMode } from "../util/date.js";
import { pending } from "../util/pending.js";

export interface PrettyFormat {
  kind: "raw" | "medium" | "short" | "full" | "fuller" | "oneline" | "reference" | "email" | "mboxrd" | "user";
  /** The format string for "user". */
  text?: BStr;
  /** "tformat" ends every record with a newline; "format" puts one between records. */
  terminator?: boolean;
}
export interface PrettyOptions {
  date?: DateMode;
  /** Digits for %h and friends; null for full names. */
  abbrev?: number | null;
  color?: boolean;
  /** Output encoding; default i18n.logOutputEncoding. */
  encoding?: BStr;
  expandTabs?: number;
  mailmap?: boolean;
}
/** The value of --pretty / --format, including names from pretty.* configuration. */
export function parsePretty(_repo: Repository, _spec: BStr): PrettyFormat {
  return pending("pretty formats");
}
/** One commit in the given format, without the "commit <id>" line that log adds. */
export function formatCommit(_repo: Repository, _oid: Oid, _format: PrettyFormat, _o: PrettyOptions = {}): BStr {
  return pending("pretty formats");
}
/** Expand %-placeholders for a commit. */
export function expandFormat(repo: Repository, oid: Oid, text: BStr, o: PrettyOptions = {}): BStr {
  return formatCommit(repo, oid, { kind: "user", text }, o);
}
