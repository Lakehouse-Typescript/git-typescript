import type { Repository } from "../repository.js";
import type { Index } from "../index/index.js";
import { lookAt } from "./attributes.js";
import { bin, type BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { isDirectory, readOrNull, readText } from "../util/fsutil.js";
import { resolve } from "../util/paths.js";
import { hasGlob, wildmatch } from "../util/wildmatch.js";

export interface IgnorePattern {
  /** Line as written, for check-ignore -v. */
  original: BStr;
  pattern: BStr;
  negative: boolean;
  dirOnly: boolean;
  base: boolean;
  glob: boolean;
  /** Directory the pattern belongs to, with a trailing slash. */
  dir: BStr;
  source: BStr;
  line: number;
}

/** Trailing spaces go unless escaped with a backslash. */
function trimTrailing(s: BStr): BStr {
  let end = s.length;
  while (end > 0 && s[end - 1] === " ") {
    let b = 0;
    while (s[end - 2 - b] === "\\") b++;
    if (b % 2 === 1) break;
    end--;
  }
  return s.slice(0, end);
}

/** A line of a file with patterns. */
function parseIgnoreLine(line: BStr, dir: BStr, source: BStr, no: number): IgnorePattern | null {
  if (line.endsWith("\r")) line = line.slice(0, -1);
  return line === "" || line[0] === "#" ? null : ignorePattern(trimTrailing(line), dir, source, no);
}

/** A pattern as it is, blanks at the end included. */
export function ignorePattern(original: BStr, dir: BStr, source: BStr, no: number): IgnorePattern | null {
  let p = original;
  let negative = false;
  if (p[0] === "!") {
    negative = true;
    p = p.slice(1);
  }
  if (p === "") return null;
  let dirOnly = false;
  if (p.endsWith("/")) {
    dirOnly = true;
    p = p.slice(0, -1);
  }
  const base = !p.includes("/");
  if (p[0] === "/") p = p.slice(1);
  return { original, pattern: p, negative, dirOnly, base, glob: hasGlob(p), dir, source, line: no };
}

export function parseIgnore(text: BStr, dir: BStr, source: BStr): IgnorePattern[] {
  if (text.startsWith("\xef\xbb\xbf")) text = text.slice(3);
  const out: IgnorePattern[] = [];
  text.split("\n").forEach((l, i) => {
    const p = parseIgnoreLine(l, dir, source, i + 1);
    if (p) out.push(p);
  });
  return out;
}

export interface IgnoreOptions {
  /** Read .gitignore files, info/exclude and core.excludesFile. */
  standard?: boolean;
  /** Name of per-directory files, when not the standard one. */
  perDirectory?: BStr;
  /** Patterns from the command line, strongest last. */
  extra?: IgnorePattern[];
  /** Lists from --exclude-from, weaker than per-directory files. */
  files?: IgnorePattern[];
  index?: () => Index | null;
  /** Told about each per-directory file, null for one that does not exist. */
  onRules?: (dir: BStr, data: Uint8Array | null) => void;
}

/** Decides whether untracked paths are ignored. */
export class Ignore {
  private outerRules: IgnorePattern[] | null = null;
  /** core.excludesFile, or where it is when nobody said. */
  readonly excludesFile: BStr | null = null;
  private readonly excludesName: BStr | null = null;
  private readonly cmdline: IgnorePattern[];
  private readonly dirs = new Map<BStr, IgnorePattern[]>();
  private readonly icase: boolean;
  private readonly names: BStr[] = [];
  /** Verdicts for directories, since an ignored directory settles everything below. */
  private readonly dirVerdict = new Map<BStr, IgnorePattern | null>();

  constructor(
    readonly repo: Repository,
    private readonly opts: IgnoreOptions = { standard: true },
  ) {
    const { ctx, config } = repo;
    this.icase = config.bool("core.ignorecase", false);
    this.cmdline = opts.extra ?? [];
    if (opts.standard) {
      this.names.push(".gitignore");
      this.excludesName = config.path("core.excludesfile", ctx) ?? ctx.xdgConfig("ignore");
      if (this.excludesName) this.excludesFile = resolve(repo.workTree ?? ctx.cwd, this.excludesName);
    }
    if (opts.perDirectory) this.names.push(opts.perDirectory);
  }

  /** Patterns for the whole work tree, the weakest ones. */
  private get outer(): IgnorePattern[] {
    if (this.outerRules) return this.outerRules;
    const { repo, opts } = this;
    const out: IgnorePattern[] = [];
    const load = (path: BStr, shown: BStr): void => {
      const t = readText(repo.ctx.fs, path);
      if (t !== null) out.push(...parseIgnore(t, "", shown));
      else if (isDirectory(repo.ctx.fs, path)) throw fatal(`cannot use ${shown} as an exclude file`);
    };
    if (this.excludesFile) load(this.excludesFile, this.excludesName ?? "");
    if (opts.standard) load(repo.gitPath("info/exclude"), repo.shownGitPath("info/exclude"));
    if (opts.files) out.push(...opts.files);
    return (this.outerRules = out);
  }

  rulesIn(dir: BStr): IgnorePattern[] {
    let r = this.dirs.get(dir);
    if (!r) {
      r = [];
      for (const n of this.names) {
        const rel = dir + n;
        let t: Uint8Array | null = null;
        if (this.repo.workTree !== null) {
          const p = `${this.repo.workTree}/${rel}`;
          const st = lookAt(this.repo.ctx, p, rel);
          if (st && (st.mode & 0o170000) === 0o120000 && n === ".gitignore") {
            this.repo.ctx.warning(`unable to access '${rel}': Too many levels of symbolic links`);
          } else if (st) t = readOrNull(this.repo.ctx.fs, p);
        }
        if (t === null) {
          // Sparse checkouts still honour ignore files that were not written out.
          const e = this.opts.index?.()?.peek(rel);
          if (e && e.skipWorktree) t = this.repo.blob(e.oid);
        }
        this.opts.onRules?.(dir, t);
        if (t !== null) r.push(...parseIgnore(bin(t), dir, rel));
      }
      this.dirs.set(dir, r);
    }
    return r;
  }

  private last(list: IgnorePattern[], path: BStr, base: BStr, isDir: boolean): IgnorePattern | null {
    for (let i = list.length - 1; i >= 0; i--) {
      const r = list[i]!;
      if (r.dirOnly && !isDir) continue;
      const t = r.base ? base : path.slice(r.dir.length);
      if (r.glob ? wildmatch(r.pattern, t, { pathname: !r.base, ignoreCase: this.icase }) : this.icase ? r.pattern.toLowerCase() === t.toLowerCase() : r.pattern === t) return r;
    }
    return null;
  }

  /** Verdict of the patterns for exactly this path, not looking at its parents. */
  private own(path: BStr, isDir: boolean): IgnorePattern | null {
    const slash = path.lastIndexOf("/");
    const base = path.slice(slash + 1);
    const hit = this.last(this.cmdline, path, base, isDir);
    if (hit) return hit;
    for (let end = slash; ; ) {
      const dir = path.slice(0, end + 1);
      const h = this.last(this.rulesIn(dir), path, base, isDir);
      if (h) return h;
      if (dir === "") break;
      end = path.lastIndexOf("/", end - 1);
    }
    return this.last(this.outer, path, base, isDir);
  }

  private dirMatch(dir: BStr): IgnorePattern | null {
    const memo = this.dirVerdict.get(dir);
    if (memo !== undefined) return memo;
    const s = dir.lastIndexOf("/");
    let v: IgnorePattern | null = null;
    if (s > 0) {
      const up = this.dirMatch(dir.slice(0, s));
      if (up && !up.negative) v = up;
    }
    v ??= this.own(dir, true);
    this.dirVerdict.set(dir, v);
    return v;
  }

  /** The pattern that decides about a path (maybe a negative one), or null. */
  match(path: BStr, isDir: boolean): IgnorePattern | null {
    if (path.endsWith("/")) {
      path = path.slice(0, -1);
      isDir = true;
    }
    return isDir ? this.dirMatch(path) : this.matchAsGiven(path, false);
  }
  /** `match` for a path as someone typed it: "dir/" is what has no name inside of dir. */
  matchAsGiven(path: BStr, isDir: boolean): IgnorePattern | null {
    const s = path.lastIndexOf("/");
    if (s > 0) {
      const up = this.dirMatch(path.slice(0, s));
      if (up && !up.negative) return up;
    }
    return this.own(path, isDir);
  }

  ignored(path: BStr, isDir: boolean): boolean {
    const m = this.match(path, isDir);
    return m !== null && !m.negative;
  }
}
