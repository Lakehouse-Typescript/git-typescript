import type { BStr } from "./bytes.js";

/**
 * Names that some file systems treat as the same file: HFS+ ignores certain
 * invisible characters, NTFS ignores trailing dots and spaces, knows streams
 * ("name:stream") and invents short names ("GIT~1").
 */

export interface DotName {
  /** Without the leading dot, in lower case. */
  readonly name: BStr;
  /** Prefix of the short name NTFS makes when the plain ones are taken. */
  readonly hashed: BStr;
}
export const DOT_GITMODULES: DotName = { name: "gitmodules", hashed: "gi7eba" };
export const DOT_GITATTRIBUTES: DotName = { name: "gitattributes", hashed: "gi7d29" };
export const DOT_GITIGNORE: DotName = { name: "gitignore", hashed: "gi250a" };
export const DOT_MAILMAP: DotName = { name: "mailmap", hashed: "maba30" };

// U+200C-200F, U+202A-202E, U+206A-206F and U+FEFF, as UTF-8 bytes.
const HFS_IGNORED = /\xe2\x80[\x8c-\x8f\xaa-\xae]|\xe2\x81[\xaa-\xaf]|\xef\xbb\xbf/g;

/** Lower case, without the characters HFS+ skips. */
function hfsFold(name: BStr): BStr {
  return (name.includes("\xe2") || name.includes("\xef") ? name.replace(HFS_IGNORED, "") : name).toLowerCase();
}

export function isHfsDotGit(name: BStr): boolean {
  return hfsFold(name) === ".git";
}

/** Any part of a path with backslashes that NTFS would open as ".git". */
export function isNtfsDotGit(name: BStr): boolean {
  for (const part of name.split("\\")) if (/^(\.git|git~1)[ .]*(:|$)/i.test(part)) return true;
  return false;
}

export function isDotName(name: BStr, want: DotName): boolean {
  return hfsFold(name) === "." + want.name || isNtfsDotName(name, want);
}

function isNtfsDotName(name: BStr, want: DotName): boolean {
  const colon = name.indexOf(":");
  const base = (colon < 0 ? name : name.slice(0, colon)).replace(/[ .]+$/, "").toLowerCase();
  if (base === "." + want.name) return true;
  const m = /^(.*)~([1-9]\d*)$/s.exec(base);
  if (!m) return false;
  if (m[1] === want.name.slice(0, 6) && /^[1-4]$/.test(m[2]!)) return true;
  return base.length === 8 && want.hashed.startsWith(m[1]!);
}
