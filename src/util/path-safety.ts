import type { Config } from "../config/config.js";
import type { BStr } from "./bytes.js";

/** Names that some file system would take for one of git's own files. */

export type DotFile = "git" | "gitmodules" | "gitattributes" | "gitignore" | "mailmap";

/** NTFS short names: the first six letters, and the hashed form used after four collisions. */
const SHORT: Record<Exclude<DotFile, "git">, [BStr, BStr]> = {
  gitmodules: ["gitmod", "gi7eba"],
  gitattributes: ["gitatt", "gi7d29"],
  gitignore: ["gitign", "gi250a"],
  mailmap: ["mailma", "maba30"],
};

// Code points HFS+ leaves out when it compares names.
const HFS_IGNORED = /\xe2\x80[\x8c-\x8f\xaa-\xae]|\xe2\x81[\xaa-\xaf]|\xef\xbb\xbf/g;

export function isHfsDotFile(name: BStr, which: DotFile): boolean {
  return name.replace(HFS_IGNORED, "").toLowerCase() === "." + which;
}

export function isNtfsDotFile(name: BStr, which: DotFile): boolean {
  // Trailing spaces and dots, and anything after a colon, do not count.
  const core = name.replace(/^([^:]*):[^]*$/, "$1").replace(/[ .]+$/, "").toLowerCase();
  if (core === "." + which) return true;
  if (which === "git") return core === "git~1";
  const [plain, hashed] = SHORT[which];
  if (core.length !== 8) return false;
  if (/^~[1-4]$/.test(core.slice(6)) && core.startsWith(plain)) return true;
  const tilde = core.indexOf("~");
  return tilde >= 0 && /^~[1-9]\d*$/.test(core.slice(tilde)) && core.slice(0, tilde) === hashed.slice(0, tilde);
}

export function isDotFile(name: BStr, which: DotFile): boolean {
  return isHfsDotFile(name, which) || isNtfsDotFile(name, which);
}

const SUSPICIOUS = /git|~|\\|^\/|\/\/|\/$|^$|(?:^|\/)\.{1,2}(?:\/|$)/i;

const MAX_LENGTH = 1073740799;

/** Tells which paths may enter the index. */
export class PathRules {
  private readonly hfs: boolean;
  private readonly ntfs: boolean;
  private readonly longest: number;
  constructor(config: Config) {
    this.hfs = config.bool("core.protecthfs", false);
    this.ntfs = config.bool("core.protectntfs", true);
    this.longest = config.size("index.maxpathlen") ?? MAX_LENGTH;
  }

  ok(path: BStr, mode = 0): boolean {
    if (path.length > this.longest) return false;
    if (!SUSPICIOUS.test(path) && !(this.hfs && /[\xe2\xef]/.test(path))) return true;
    const link = (mode & 0o170000) === 0o120000;
    for (const part of path.split("/")) {
      if (part === "" || part === "." || part === ".." || part.toLowerCase() === ".git") return false;
      if (link && part.toLowerCase() === ".gitmodules") return false;
      if (this.hfs && (isHfsDotFile(part, "git") || (link && isHfsDotFile(part, "gitmodules")))) return false;
      if (!this.ntfs) continue;
      for (const p of part.split("\\")) if (isNtfsDotFile(p, "git") || (link && isNtfsDotFile(p, "gitmodules"))) return false;
    }
    return true;
  }
}
