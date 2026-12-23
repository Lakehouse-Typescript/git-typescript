import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import type { DiffOptions } from "./options.js";

/** A path the way the output shows it: relative to a directory when asked. */
export function shownPath(path: BStr, opts: DiffOptions): BStr {
  const { relative } = opts;
  if (!relative || !path.startsWith(relative)) return path;
  return path.slice(relative.length).replace(/^\/+/, "");
}

/** Whether bytes above 127 are quoted (core.quotePath). */
export function quotesHigh(repo: Repository | null): boolean {
  return repo?.config.bool("core.quotepath", true) ?? true;
}
