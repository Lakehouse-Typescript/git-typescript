import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { readText } from "../util/fsutil.js";
import { wildmatch } from "../util/wildmatch.js";
import { parseIgnore, type IgnorePattern } from "./ignore.js";

/** Which tracked files a sparse checkout wants in the work tree. */
export class SparsePatterns {
  /** Directory-only patterns, answered from sets instead of by matching. */
  readonly cone: boolean;
  /** Everything is wanted. */
  readonly full: boolean = false;
  /** Directories wanted with everything below. */
  readonly recursive = new Set<BStr>();
  /** Directories of which only the direct files are wanted. */
  readonly parents = new Set<BStr>();
  private readonly verdicts = new Map<BStr, boolean | null>();
  private readonly icase: boolean;

  constructor(
    readonly repo: Repository,
    readonly patterns: IgnorePattern[],
    cone: boolean,
    private readonly quiet = false,
  ) {
    this.icase = repo.config.bool("core.ignorecase", false);
    if (cone) {
      const root = this.readCone();
      this.cone = root !== null;
      this.full = root === "all";
    } else this.cone = false;
  }

  /** Files at the top and everything in some directories. */
  static ofDirectories(repo: Repository, dirs: Iterable<BStr>): SparsePatterns {
    const s = new SparsePatterns(repo, parseIgnore("/*\n!/*/\n", "", ""), true);
    for (const dir of [...new Set(dirs)].sort()) if (dir !== "" && s.dir(dir) !== "all") s.want(dir);
    return s;
  }
  private want(dir: BStr): void {
    this.recursive.add(dir);
    for (let s = dir.lastIndexOf("/"); s > 0; s = dir.lastIndexOf("/", s - 1)) this.parents.add(dir.slice(0, s));
  }

  /** Fill the sets; null when a pattern does not have the directory form. */
  private readCone(): "all" | "files" | "none" | null {
    let root: "all" | "files" | "none" = "none";
    /** What a negative pattern was about: the directory, and all directories in it. */
    const closed = new Set<BStr>();
    const refuse = (why: (shown: BStr) => string, p: IgnorePattern): null => {
      if (this.quiet) return null;
      this.repo.ctx.warning(why(p.original.replace(/^!/, "").replace(/\/$/, "")));
      this.repo.ctx.warning("disabling cone pattern matching");
      return null;
    };
    for (const p of this.patterns) {
      const text = p.original;
      if (text === "/*") root = "all";
      else if (text === "!/*/") {
        if (root === "all") root = "files";
      } else {
        const inner = p.negative && text.endsWith("/*/");
        const body = text.slice(p.negative ? 2 : 1, inner ? -3 : -1);
        const dir = p.dirOnly && body !== "" && text[p.negative ? 1 : 0] === "/" ? unescapeCone(body) : null;
        if (dir === null) return refuse((t) => `unrecognized pattern: '${t}'`, p);
        if (p.negative) {
          if (!inner || !this.recursive.delete(dir)) return refuse((t) => `unrecognized negative pattern: '${t}'`, p);
          this.parents.add(dir);
          closed.add(dir).add(dir + "/*");
        } else {
          if (closed.has(dir)) return refuse((t) => `your sparse-checkout file may have issues: pattern '${t}' is repeated`, p);
          this.want(dir);
        }
      }
    }
    for (const d of this.recursive) this.parents.delete(d);
    return root;
  }

  private key(p: BStr): BStr {
    return this.icase ? p.toLowerCase() : p;
  }

  /** Whether everything below a directory is wanted ("all"), nothing ("none"), or it depends. */
  dir(dir: BStr): "all" | "some" | "none" {
    if (this.full) return "all";
    if (!this.cone) return "some";
    if (dir === "") return "some";
    for (let s = dir.indexOf("/"); ; s = dir.indexOf("/", s + 1)) {
      if (this.recursive.has(s < 0 ? dir : dir.slice(0, s))) return "all";
      if (s < 0) break;
    }
    return this.parents.has(dir) ? "some" : "none";
  }

  /** Whether a file is wanted. */
  includes(path: BStr): boolean {
    if (this.full) return true;
    const slash = path.lastIndexOf("/");
    if (this.cone) {
      if (slash < 0) return true;
      const d = path.slice(0, slash);
      let v = this.verdicts.get(d);
      if (v === undefined) this.verdicts.set(d, (v = this.dir(d) !== "none"));
      return v!;
    }
    return this.own(path, false) ?? (slash < 0 ? false : (this.dirVerdict(path.slice(0, slash)) ?? false));
  }

  /** Whether a file is wanted by its own path, whatever is said about its directories. */
  names(path: BStr): boolean {
    return this.own(path, false) === true;
  }

  private dirVerdict(dir: BStr): boolean | null {
    let v = this.verdicts.get(dir);
    if (v === undefined) {
      const s = dir.lastIndexOf("/");
      v = this.own(dir, true) ?? (s < 0 ? null : this.dirVerdict(dir.slice(0, s)));
      this.verdicts.set(dir, v);
    }
    return v;
  }
  private own(path: BStr, isDir: boolean): boolean | null {
    const base = path.slice(path.lastIndexOf("/") + 1);
    for (let i = this.patterns.length - 1; i >= 0; i--) {
      const r = this.patterns[i]!;
      if (r.dirOnly && !isDir) continue;
      const t = r.base ? base : path;
      const hit = r.glob ? wildmatch(r.pattern, t, { pathname: !r.base, ignoreCase: this.icase }) : this.key(r.pattern) === this.key(t);
      if (hit) return !r.negative;
    }
    return null;
  }
}

/** Undo the escaping of a directory pattern; null when it holds a live wildcard, or escapes something else. */
function unescapeCone(s: BStr): BStr | null {
  let out = "";
  for (let i = 0; i < s.length; i++) {
    let c = s[i]!;
    if (c === "\\") {
      c = s[++i] ?? "";
      if (!/[\\*?[]/.test(c)) return null;
    } else if (/[*?[]/.test(c)) return null;
    out += c;
  }
  return out;
}

export const sparseFile = (repo: Repository): BStr => repo.gitPath("info/sparse-checkout");

/** The sparse checkout in force, or null when all files are wanted. */
export function loadSparse(repo: Repository, quiet = false): SparsePatterns | null {
  return repo.config.bool("core.sparsecheckout", false) ? readSparse(repo, quiet) : null;
}

/** The patterns in the file for sparse checkouts, or null when there is none. */
export function readSparse(repo: Repository, quiet = false): SparsePatterns | null {
  const text = readText(repo.ctx.fs, sparseFile(repo));
  if (text === null) return null;
  return new SparsePatterns(repo, parseIgnore(text, "", ""), repo.config.bool("core.sparsecheckoutcone", false), quiet);
}
