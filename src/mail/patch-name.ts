import { sanitizeSubject } from "../revision/pretty.js";
import type { BStr } from "../util/bytes.js";
import type { SeriesOptions } from "./series-options.js";

/** Name of the file for one mail of a series. */
export function patchFileName(nr: number, subject: BStr, o: SeriesOptions): BStr {
  if (o.numberedFiles) return String(nr);
  const version = o.reroll === null ? "" : sanitizeSubject(`v${o.reroll}`) + "-";
  const room = Math.max(o.maxName, "0000-".length + o.suffix.length) - o.suffix.length - 1;
  return `${version}${String(nr).padStart(4, "0")}-${subject}`.slice(0, room) + o.suffix;
}
