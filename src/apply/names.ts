import { trimEndBytes, type BStr } from "../util/bytes.js";
import { unquoteC } from "../util/quote.js";

/** File names as they stand in the headers of patches. */

/** Take directories off the front; null when there are not that many. */
export function strip(name: BStr, count: number): BStr | null {
  let at = 0;
  for (; count > 0; count--) {
    at = name.indexOf("/", at) + 1;
    if (at === 0) return null;
  }
  return name.slice(at);
}

/** Slashes in a row count as one. */
export const squeezed = (name: BStr): BStr => name.replace(/\/{2,}/g, "/");

const unquoted = (text: BStr): BStr | null => (text[0] === '"' ? (unquoteC(text)?.value ?? null) : null);

const TIMESTAMP = /[ \t](?:\d\d|\d{4})-\d\d-\d\d(?: \d\d:\d\d:\d\d(?:\.\d+)?)?(?: [+-]\d\d:?\d\d)?$/;

/** The name when it is in quotes. */
function quotedName(rest: BStr, depth: number): BStr | null {
  const q = unquoted(rest);
  return q === null ? null : strip(squeezed(q), depth);
}

/** The name on a "---" or "+++" line, which other programs follow with a time. Not stripped yet. */
function rawName(rest: BStr): BStr {
  const time = TIMESTAMP.exec(rest);
  if (time) return trimEndBytes(rest.slice(0, time.index));
  const tab = rest.indexOf("\t");
  return tab < 0 ? rest : rest.slice(0, tab);
}

export const isDevNull = (rest: BStr): boolean => /^\/dev\/null(?:[ \t\n\r]|$)/.test(rest);

/** Whether the time on the line is the start of 1970, which stands for a file that does not exist. */
export function saysMissing(rest: BStr): boolean {
  const m = /\t(\d{4})-(\d\d)-(\d\d) (\d\d):(\d\d):(\d\d)(?:\.0+)? ([+-])(\d\d):?(\d\d)$/.exec(rest);
  if (!m) return false;
  const [y, mon, d, h, min, s] = m.slice(1, 7).map(Number) as [number, number, number, number, number, number];
  const zone = (Number(m[8]) * 60 + Number(m[9])) * (m[7] === "-" ? -1 : 1);
  return Date.UTC(y, mon - 1, d, h, min, s) === zone * 60000;
}

export interface NameRules {
  /** Directories to take off; null when nobody said. A guess holds for all that follows. */
  strip: number | null;
  /** Current directory below the top, with a slash at its end. */
  prefix: BStr;
  /** Directory put before all names, with a slash at its end. */
  root: BStr;
}

/** How many directories a name seems to have too many, or null. */
function guessStrip(rest: BStr, { prefix, root }: NameRules): number | null {
  if (isDevNull(rest)) return null;
  const name = root + rawName(rest);
  if (!name.includes("/")) return 0;
  if (prefix === "") return null;
  const depth = prefix.split("/").length - 1;
  if (name.startsWith(prefix)) return depth;
  return name.startsWith(prefix, name.indexOf("/") + 1) ? depth + 1 : null;
}

export interface NamePair {
  oldName: BStr | null;
  newName: BStr | null;
  isNew: boolean | null;
  isDelete: boolean | null;
}

/** Names from two lines without a git header, after their "--- " and "+++ ". Null when there are none. */
export function traditionalNames(before: BStr, after: BStr, rules: NameRules): NamePair | null {
  if (rules.strip === null) {
    const a = guessStrip(before, rules);
    const b = guessStrip(after, rules);
    rules.strip = a === null ? b : a === b ? a : null;
  }
  const depth = rules.strip ?? 1;
  const plain = (rest: BStr): BStr | null => strip(squeezed(rawName(rest)), depth);
  const take = (rest: BStr): BStr | null => quotedName(rest, depth) ?? plain(rest);
  if (isDevNull(before)) {
    const name = take(after);
    return name === null ? null : { oldName: null, newName: name, isNew: true, isDelete: false };
  }
  const old = take(before);
  if (isDevNull(after)) return old === null ? null : { oldName: old, newName: null, isNew: false, isDelete: true };
  let name = quotedName(after, depth);
  if (name === null) {
    const now = plain(after);
    // "file" and "file.orig" mean "file".
    name = now === null || (old !== null && now.length > old.length && now.startsWith(old)) ? old : now;
  }
  if (name === null) return null;
  if (saysMissing(before)) return { oldName: null, newName: name, isNew: true, isDelete: false };
  if (saysMissing(after)) return { oldName: name, newName: null, isNew: false, isDelete: true };
  return { oldName: name, newName: name, isNew: null, isDelete: null };
}

/** The name on a header line that git wrote. */
export function gitName(rest: BStr, depth: number): BStr | null {
  const tab = rest.indexOf("\t");
  return quotedName(rest, depth) ?? strip(squeezed(tab < 0 ? rest : rest.slice(0, tab)), depth);
}

/** The name on a "diff --git" line, when both sides say the same. */
export function commonName(rest: BStr, depth: number): BStr | null {
  if (rest[0] === '"') {
    const first = unquoteC(rest);
    const a = first && strip(first.value, depth);
    if (!first || !a) return null;
    const second = unquoted(rest.slice(first.end).replace(/^[ \t]+/, ""));
    return second !== null && strip(second, depth) === a ? a : null;
  }
  const quote = rest.indexOf('"');
  if (quote > 0) {
    const second = unquoted(rest.slice(quote));
    if (second !== null) {
      const b = strip(second, depth);
      return b && strip(trimEndBytes(rest.slice(0, quote)), depth) === b ? b : null;
    }
  }
  for (let i = rest.search(/[ \t]/); i >= 0 && i < rest.length; i++) {
    if (rest[i] !== " " && rest[i] !== "\t") continue;
    const a = strip(rest.slice(0, i), depth);
    if (a && strip(rest.slice(i + 1), depth) === a) return a;
  }
  return null;
}
