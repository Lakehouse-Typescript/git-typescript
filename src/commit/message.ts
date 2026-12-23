import type { BStr } from "../util/bytes.js";
import { pending } from "../util/pending.js";

/** `git stripspace`: trailing blanks, runs of empty lines, and optionally comment lines removed. */
export function stripSpace(_text: BStr, _commentPrefix: BStr | null = null): BStr {
  return pending("message cleanup");
}
export type Cleanup = "strip" | "whitespace" | "verbatim" | "scissors";
/** Clean a commit or tag message the way --cleanup says. */
export function cleanupMessage(_text: BStr, _how: Cleanup, _commentPrefix: BStr = "#"): BStr {
  return pending("message cleanup");
}
