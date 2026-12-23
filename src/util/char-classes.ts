import { CharSet } from "./charset.js";

/** Classes of characters that patterns can name. */

const range = (from: string, to: string): CharSet => new CharSet([[from.charCodeAt(0), to.charCodeAt(0)]]);
const UPPER = range("A", "Z");
const LOWER = range("a", "z");
const DIGIT = range("0", "9");
const ASCII: Record<string, CharSet> = {
  alpha: UPPER.plus(LOWER),
  digit: DIGIT,
  alnum: UPPER.plus(LOWER, DIGIT),
  upper: UPPER,
  lower: LOWER,
  space: CharSet.of(" \t\n\r\f\v"),
  blank: CharSet.of(" \t"),
  punct: range("!", "/").plus(range(":", "@"), range("[", "`"), range("{", "~")),
  print: range(" ", "~"),
  graph: range("!", "~"),
  cntrl: new CharSet([[0, 0x1f], [0x7f, 0x7f]]),
  xdigit: DIGIT.plus(range("A", "F"), range("a", "f")),
};
/** What the classes hold beyond ASCII. */
const BEYOND: Record<string, string> = {
  alpha: "[\\p{Alphabetic}\\p{Nd}]",
  alnum: "[\\p{Alphabetic}\\p{Nd}]",
  upper: "\\p{Uppercase}",
  lower: "\\p{Lowercase}",
  space: "(?![\\u00a0\\u2007\\u202f])\\p{Z}",
  blank: "(?![\\u00a0\\u2007\\u202f])\\p{Zs}",
  punct: "(?![\\p{Alphabetic}\\p{Nd}\\p{Z}\\p{Cc}])\\p{Assigned}",
  print: "(?![\\p{Cc}\\u2028\\u2029])\\p{Assigned}",
  graph: "(?![\\p{Cc}\\p{Z}])\\p{Assigned}",
  cntrl: "[\\p{Cc}\\u2028\\u2029]",
};

/** The class of that name, or undefined. */
export function classSet(name: string, utf8: boolean): CharSet | undefined {
  const own = Object.hasOwn(ASCII, name) ? ASCII[name] : undefined;
  const more = utf8 ? BEYOND[name] : undefined;
  return own && more !== undefined ? own.plus(CharSet.matching(more).without(ASCII_ONLY)) : own;
}
const ASCII_ONLY = new CharSet([[0, 0x7f]]);
export const wordSet = (utf8: boolean): CharSet => classSet("alnum", utf8)!.plus(CharSet.of("_"));

/** Where words start ("<") or end (">"), either of them ("b") or neither ("B"). */
export function wordEdge(kind: string, utf8: boolean): string {
  if (!utf8) return kind === "<" ? "\\b(?=\\w)" : kind === ">" ? "\\b(?<=\\w)" : `\\${kind}`;
  const w = wordSet(true).source(true);
  if (kind === "<") return `(?<!${w})(?=${w})`;
  if (kind === ">") return `(?<=${w})(?!${w})`;
  return kind === "b" ? `(?:(?<!${w})(?=${w})|(?<=${w})(?!${w}))` : `(?:(?<=${w})(?=${w})|(?<!${w})(?!${w}))`;
}
