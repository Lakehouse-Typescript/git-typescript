import { S_IFGITLINK, S_IFMT } from "../platform/types.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { isAbs } from "../util/paths.js";
import { wildmatch } from "../util/wildmatch.js";
import { Attributes, lazyIndex, type AttrValue } from "./attributes.js";

type AttrTest = { name: BStr; want: AttrValue | null };

export interface PathspecItem {
  /** As it was given; "." when it is only implied by exclusions. */
  original: BStr;
  implied?: boolean;
  /** Pattern relative to the work tree, magic removed. */
  match: BStr;
  exclude: boolean;
  icase: boolean;
  literal: boolean;
  glob: boolean;
  /** Set when the item cannot contain wildcards, so prefix comparison is enough. */
  plain: boolean;
  /** Leading part that must match exactly even with icase. */
  prefixLen: number;
  attrs: AttrTest[];
  dirOnly: boolean;
  /** What comes before the first wildcard. */
  lead: BStr;
}

const MAGIC = new Set(["top", "literal", "icase", "glob", "exclude"]);
const MNEMONIC: Record<string, string> = { top: "/", exclude: "!" };

export interface PathspecOptions {
  /** Do not treat a missing argument list as "everything below the current directory". */
  preferFull?: boolean;
  preferCwd?: boolean;
  /** Magic the command cannot handle. */
  reject?: string[];
  command?: string;
  /** Paths belong to some directory tree, not to the repository. */
  anyTree?: boolean;
}
/** What is needed to know where paths start. */
export type PathspecPlace = Pick<Repository, "ctx" | "prefix" | "workTree"> & Partial<Pick<Repository, "tryRepoPath" | "refuseLost">>;

const isRepository = (place: PathspecPlace): place is Repository => "odb" in place;
function attributesOf(place: PathspecPlace): (() => Attributes) | null {
  if (!isRepository(place)) return null;
  let known: Attributes | null = null;
  return () => (known ??= new Attributes(place, "checkin", lazyIndex(place)));
}

function attrValue(text: BStr): BStr {
  const v = text.replace(/\\(.)/g, "$1");
  if (/^(?:\\.|[^\\])*\\$/.test(text)) throw fatal("Escape character '\\' not allowed as last character in attr value");
  const odd = /[^-\w,]/.exec(v);
  if (odd) throw fatal(`cannot use '${odd[0]}' for value matching`);
  return v;
}

function parseAttr(spec: BStr): AttrTest[] {
  const out: AttrTest[] = [];
  for (const w of spec.split(" ")) {
    if (w === "") continue;
    let name = w;
    let want: AttrValue | null = true;
    if (w[0] === "-") [name, want] = [w.slice(1), false];
    else if (w[0] === "!") [name, want] = [w.slice(1), null];
    else if (w.includes("=")) [name, want] = [w.slice(0, w.indexOf("=")), attrValue(w.slice(w.indexOf("=") + 1))];
    if (!/^[A-Za-z0-9_.][A-Za-z0-9_.-]*$/.test(name)) throw fatal(`invalid attribute name ${name}`);
    out.push({ name, want });
  }
  return out;
}

/** For long lists of plain names, look up a path and its parents instead of trying every argument for every file. */
class PlainPaths {
  private readonly names = new Map<BStr, number[]>();
  /** Directories that lead to a named path, even when they are also named themselves. */
  readonly parents = new Set<BStr>();

  constructor(items: readonly PathspecItem[]) {
    items.forEach(({ match }, i) => {
      const known = this.names.get(match);
      if (known) {
        known.push(i);
        return;
      }
      this.names.set(match, [i]);
      for (let end = match.lastIndexOf("/"); end > 0; end = match.lastIndexOf("/", end - 1)) {
        const dir = match.slice(0, end);
        if (this.parents.has(dir)) break;
        this.parents.add(dir);
      }
    });
  }

  matches(path: BStr, used?: Set<number>): boolean {
    let found = false;
    for (let end = path.length; end > 0; end = path.lastIndexOf("/", end - 1)) {
      const indices = this.names.get(path.slice(0, end));
      if (!indices) continue;
      if (!used) return true;
      // A file can account for several arguments, including duplicates and enclosing directories.
      for (const i of indices) used.add(i);
      found = true;
    }
    return found;
  }
}

export class Pathspec {
  private readonly plain: PlainPaths | null = null;

  private constructor(
    readonly items: PathspecItem[],
    private readonly attributes: (() => Attributes) | null,
    /** How many directories below what an item names its files may be. */
    private readonly depth = Infinity,
  ) {
    // Small lists are cheaper to scan. Keep all special matching rules in the general matcher.
    if (items.length >= 16 && depth === Infinity && items.every((it) => it.plain && !it.icase && !it.exclude && !it.dirOnly && !it.attrs.length && it.match !== "")) {
      this.plain = new PlainPaths(items);
    }
  }

  static readonly ALL = new Pathspec([], null);

  /** Just this path. */
  static exact(path: BStr): Pathspec {
    return new Pathspec([{ original: path, match: path, exclude: false, icase: false, literal: true, glob: false, plain: true, prefixLen: 0, attrs: [], dirOnly: false, lead: path }], null);
  }

  static parse(repo: PathspecPlace, args: readonly BStr[], opts: PathspecOptions = {}, attributes: (() => Attributes) | null = attributesOf(repo)): Pathspec {
    const { ctx } = repo;
    if (args.length === 0) {
      if (!opts.preferCwd || repo.prefix === "") return Pathspec.ALL;
      const it: PathspecItem = { original: repo.prefix, match: repo.prefix, exclude: false, icase: false, literal: false, glob: false, plain: true, prefixLen: repo.prefix.length, attrs: [], dirOnly: true, lead: repo.prefix };
      return new Pathspec([it], attributes);
    }
    const literalAll = ctx.envBool("GIT_LITERAL_PATHSPECS", false);
    const globAll = ctx.envBool("GIT_GLOB_PATHSPECS", false);
    const noglobAll = ctx.envBool("GIT_NOGLOB_PATHSPECS", false);
    const icaseAll = ctx.envBool("GIT_ICASE_PATHSPECS", false);
    if (globAll && noglobAll) throw fatal("global 'glob' and 'noglob' pathspec settings are incompatible");
    if (literalAll && (globAll || noglobAll || icaseAll)) throw fatal("global 'literal' pathspec setting is incompatible with all other global pathspec settings");
    const items: PathspecItem[] = [];
    if (args.includes("")) throw fatal("empty string is not a valid pathspec. please use . instead if you meant to match all paths");
    for (const original of args) {
      let rest = original;
      let top = false;
      let exclude = false;
      let icase = icaseAll;
      let literal = literalAll;
      let glob = false;
      let attrs: AttrTest[] = [];
      let noglob = noglobAll;
      if (!literalAll && original[0] === ":") {
        if (original[1] === "(") {
          const end = matchingParen(original);
          for (const m of splitMagic(original.slice(2, end < 0 ? undefined : end))) {
            if (m === "") continue;
            if (m.startsWith("attr:")) {
              if (attrs.length) throw fatal("Only one 'attr:' specification is allowed.");
              attrs = parseAttr(m.slice(5));
              if (!attrs.length) throw fatal("attr spec must not be empty");
              continue;
            }
            if (m.startsWith("prefix:")) continue;
            if (!MAGIC.has(m)) throw fatal(`Invalid pathspec magic '${m}' in '${original}'`);
            if (m === "top") top = true;
            else if (m === "literal") literal = true;
            else if (m === "icase") icase = true;
            else if (m === "glob") glob = true;
            else exclude = true;
          }
          if (end < 0) throw fatal(`Missing ')' at the end of pathspec magic in '${original}'`);
          rest = original.slice(end + 1);
        } else {
          let i = 1;
          for (; i < original.length && original[i] !== ":"; i++) {
            const c = original[i]!;
            if (c === "/") top = true;
            else if (c === "!" || c === "^") exclude = true;
            else if (/[!"#%&',\-;<=>@_`~]/.test(c)) throw fatal(`Unimplemented pathspec magic '${c}' in '${original}'`);
            else break;
          }
          if (original[i] === ":") i++;
          rest = original.slice(i);
          if (rest === "" && !exclude && !top) {
            // ":" alone means "no pathspec", and next to others everything.
            if (args.length === 1) return Pathspec.ALL;
            items.push({ ...Pathspec.exact("").items[0]!, original });
            continue;
          }
        }
        if (literal && glob) throw fatal(`${original}: 'literal' and 'glob' are incompatible`);
      }
      const uses: Record<string, boolean> = { top, literal, glob, icase, exclude, attr: attrs.length > 0 };
      const refused = Object.keys(uses).filter((m) => uses[m] && opts.reject?.includes(m));
      if (refused.length) throw fatal(`${original}: pathspec magic not supported by this command: ${refused.map((m) => `'${m}'${m in MNEMONIC ? ` (mnemonic: '${MNEMONIC[m]}')` : ""}`).join(", ")}`);
      if (globAll && !literal) glob = true;
      if (noglob && !glob) literal = true;
      const trailing = /(^|\/)\.{0,2}$/.test(rest) && rest !== "/";
      let match: BStr;
      let prefixLen = 0;
      if (top && !isAbs(rest)) {
        const n = normalize(rest);
        if (n === null) throw fatal(`${original}: '${rest}' is outside repository${repo.workTree ? ` at '${repo.workTree}'` : ""}`);
        match = n;
      } else {
        let p: BStr | null;
        if (repo.workTree === null) p = isAbs(rest) ? null : normalize(rest);
        else if (isAbs(rest)) p = repo.tryRepoPath?.(rest)?.replace(/\/$/, "") ?? null;
        else p = normalize(repo.prefix + rest);
        if (p === null && opts.anyTree) throw fatal(`'${original}' is outside the directory tree`);
        if (p === null) {
          repo.refuseLost?.(rest);
          throw fatal(`${original}: '${rest}' is outside repository${repo.workTree ? ` at '${repo.workTree}'` : ""}`);
        }
        match = p;
        if (!isAbs(rest)) prefixLen = keptPrefix(repo.prefix, rest);
      }
      if (trailing && match !== "" && !match.endsWith("/")) match += "/";
      const plain = literal || !/[*?[\\]/.test(match.slice(prefixLen));
      items.push({ original, match, exclude, icase, literal, glob, plain, prefixLen, attrs, dirOnly: match.endsWith("/"), lead: plain ? match : match.slice(0, match.search(/[*?[\\]/)) });
    }
    if (items.length && items.every((i) => i.exclude)) {
      items.push({ original: ".", implied: true, match: repo.workTree !== null && opts.preferCwd ? repo.prefix.replace(/\/$/, "") : "", exclude: false, icase: false, literal: false, glob: false, plain: true, prefixLen: 0, attrs: [], dirOnly: false, lead: "" });
    }
    return new Pathspec(items, attributes);
  }

  /** The same, but without what lies more than so many directories below the names; wildcards are not held back. */
  limitedTo(depth: number): Pathspec {
    if (depth < 0) return this;
    const all: PathspecItem = { ...Pathspec.exact("").items[0]!, literal: false };
    return new Pathspec(this.items.length ? this.items : [all], this.attributes, depth);
  }
  private isTooDeep(it: PathspecItem, path: BStr): boolean {
    if (this.depth === Infinity || it.exclude) return false;
    const rest = path.slice(it.match === "" || it.dirOnly ? it.match.length : it.match.length + 1);
    return rest.split("/").length - 1 > this.depth;
  }

  get empty(): boolean {
    return this.items.length === 0;
  }

  /** What is asked for as paths that contain everything selected, or null when patterns have a say in it. */
  plainPaths(): BStr[] | null {
    const items = this.items.filter((it) => !it.exclude);
    return items.length && items.every((it) => it.plain && !it.icase && it.match !== "") ? items.map((it) => it.match.replace(/\/$/, "")) : null;
  }

  private itemMatches(it: PathspecItem, path: BStr, isDir: boolean): boolean {
    return this.textMatches(it, path, isDir) && this.attrsMatch(it, path);
  }
  private textMatches(it: PathspecItem, path: BStr, isDir: boolean): boolean {
    const m = it.match;
    if (m === "") return !this.isTooDeep(it, path);
    const eq = (a: BStr, b: BStr): boolean => (it.icase ? a.slice(0, it.prefixLen) === b.slice(0, it.prefixLen) && a.toLowerCase() === b.toLowerCase() : a === b);
    if (path.length >= m.length && eq(path.slice(0, m.length), m) && (path.length === m.length || it.dirOnly || path[m.length] === "/") && !this.isTooDeep(it, path)) return true;
    if (it.dirOnly && isDir && eq(path, m.slice(0, -1))) return true;
    // What comes after plain text is a pattern of its own: "a**" matches all that begins with "a".
    const from = Math.max(it.prefixLen, it.lead.length);
    if (it.plain || (from && !eq(path.slice(0, from), m.slice(0, from)))) return false;
    return wildmatch(m.slice(from), path.slice(from), { pathname: it.glob, ignoreCase: it.icase });
  }
  private attrsMatch(it: PathspecItem, path: BStr): boolean {
    if (!it.attrs.length) return true;
    const a = this.attributes?.();
    return it.attrs.every((t) => (a?.get(path, t.name) ?? null) === t.want);
  }

  /** Whether a file (or directory, without its slash) is selected. `used` collects matching item numbers. */
  matches(path: BStr, isDir = false, used?: Set<number>): boolean {
    if (this.plain) return this.plain.matches(path, used);
    return this.pick((it) => this.itemMatches(it, path, isDir), used);
  }
  /** `matches` for a directory in a tree: files below it may have attributes that it lacks. */
  matchesTree(path: BStr): boolean {
    if (this.plain) return this.plain.matches(path);
    return this.pick((it) => this.textMatches(it, path, true) && (!it.exclude || this.attrsMatch(it, path)));
  }
  /** Whether attributes play a part, so that a directory may match without its files. */
  get byAttribute(): boolean {
    return this.items.some((it) => it.attrs.length > 0);
  }
  /**
   * Whether a file, or a directory with a slash, goes together with a
   * directory above it that matches: what it says nothing about is as it is there.
   */
  matchesWithin(dir: BStr, path: BStr): boolean {
    const a = this.attributes?.();
    const own = (t: AttrTest): boolean => (a?.get(path, t.name) ?? a?.get(dir + "/", t.name) ?? null) === t.want;
    const below = path.endsWith("/") ? path.slice(0, -1) : null;
    return this.pick((it) => (below === null ? this.textMatches(it, path, false) : this.reaches(it, below) || this.textMatches(it, below, true)) && it.attrs.every(own));
  }
  private pick(fits: (it: PathspecItem) => boolean, used?: Set<number>): boolean {
    if (this.items.length === 0) return true;
    let yes = false;
    for (let i = 0; i < this.items.length; i++) {
      const it = this.items[i]!;
      if (it.exclude) continue;
      if (yes && !used) break;
      if (fits(it)) {
        yes = true;
        used?.add(i);
      }
    }
    if (!yes) return false;
    for (let i = 0; i < this.items.length; i++) {
      const it = this.items[i]!;
      if (it.exclude && fits(it)) {
        used?.add(i);
        return false;
      }
    }
    return true;
  }

  /** `matches` for an entry of the index; submodules count as directories, and so does what stands for a whole one. */
  selects(e: { path: BStr; mode: number }, used?: Set<number>): boolean {
    if (this.plain) return this.plain.matches(e.path, used);
    if (!e.path.endsWith("/")) return this.matches(e.path, (e.mode & S_IFMT) === S_IFGITLINK, used);
    return this.pick((it) => this.takesAll(it, e.path.slice(0, -1)) && this.attrsMatch(it, e.path.slice(0, -1)), used);
  }

  /** Whether an exclusion covers a path. */
  excludes(path: BStr, isDir = false): boolean {
    if (this.plain) return false;
    return this.items.some((it) => it.exclude && this.itemMatches(it, path, isDir));
  }

  /**
   * Whether a directory is selected as a whole. An item that asks for a part
   * of it outweighs one that takes it along with a parent or without its
   * slash, but not "dir/" or a wildcard.
   */
  covers(dir: BStr): boolean {
    if (this.plain) return !this.plain.parents.has(dir) && this.plain.matches(dir);
    if (this.items.length === 0) return true;
    let whole = false;
    let sure = false;
    let part = false;
    for (const it of this.items) {
      if (it.exclude || !this.attrsMatch(it, dir + "/")) continue;
      // Wildcards see the slash: "?" does not select "d/", "*" does.
      if (this.textMatches(it, dir + "/", true)) {
        whole = true;
        sure ||= it.match.length > dir.length || !this.textMatches({ ...it, plain: true }, dir + "/", true);
      } else if (this.reaches(it, dir)) part = true;
    }
    return whole && (sure || !part) && !this.leavesOut(dir);
  }
  /** Whether an exclusion takes a directory away as a whole. */
  leavesOut(dir: BStr): boolean {
    if (this.plain) return false;
    return this.items.some((it) => it.exclude && this.textMatches(it, dir + "/", true) && this.attrsMatch(it, dir + "/"));
  }

  /** Whether an item may take some files below a directory (no trailing slash) and leave others. */
  splits(dir: BStr): boolean {
    if (this.plain) return this.plain.parents.has(dir);
    return this.items.some((it) => it.attrs.length > 0 || (this.reaches(it, dir) && !this.takesAll(it, dir)));
  }
  private takesAll(it: PathspecItem, dir: BStr): boolean {
    if (it.match === "" || this.textMatches({ ...it, plain: true }, dir, true)) return true;
    // A star at the end goes on through all that follows.
    return !it.plain && it.match.endsWith(it.glob ? "/**" : "*") && this.textMatches(it, dir + "/", true);
  }

  /** Whether something below a directory (no trailing slash) might be selected. */
  mayContain(dir: BStr): boolean {
    if (this.plain) return dir === "" || this.plain.parents.has(dir) || this.plain.matches(dir);
    return this.items.length === 0 || dir === "" || this.items.some((it) => !it.exclude && (it.attrs.length > 0 || this.reaches(it, dir)));
  }
  /** The same for a directory without tracked files, which needs the wanted attributes itself. */
  mayEnter(dir: BStr): boolean {
    if (this.plain) return this.plain.parents.has(dir) || this.plain.matches(dir);
    return this.items.some((it) => !it.exclude && (this.reaches(it, dir) || this.textMatches(it, dir, true)) && this.attrsMatch(it, dir + "/"));
  }
  private reaches(it: PathspecItem, dir: BStr): boolean {
    if (it.match === "") return true;
    const d = it.icase ? dir.toLowerCase() : dir;
    const x = it.icase ? it.match.toLowerCase() : it.match;
    const bare = x.endsWith("/") ? x.slice(0, -1) : x;
    if (d === bare || d.startsWith(bare + "/") || x.startsWith(d + "/")) return true;
    if (it.plain) return false;
    const lead = x.slice(0, it.lead.length);
    return d.startsWith(lead) || lead.startsWith(d + "/");
  }

  /** Whether the part of an item before its first wildcard goes through a directory. */
  passes(dir: BStr): boolean {
    if (this.plain) return this.plain.parents.has(dir);
    return this.items.some((it) => {
      if (it.exclude) return false;
      const lead = it.lead.slice(0, dir.length + 1);
      return it.icase ? lead.toLowerCase() === dir.toLowerCase() + "/" : lead === dir + "/";
    });
  }

  /** Longest directory that holds everything selected, "" when unknown. */
  commonDir(): BStr {
    let common: BStr | null = null;
    for (const it of this.items) {
      if (it.exclude) continue;
      if (it.icase) return "";
      const dir = it.lead.slice(0, it.lead.lastIndexOf("/") + 1);
      if (common === null) common = dir;
      else {
        let n = 0;
        while (n < common.length && common[n] === dir[n]) n++;
        common = common.slice(0, common.lastIndexOf("/", n - 1) + 1);
      }
    }
    return (common ?? "").replace(/\/$/, "");
  }

  /** An item as it looks from the top of the work tree: ":(top,prefix:0)a". */
  static fromTop(it: PathspecItem): BStr {
    if (it.implied) return it.original;
    const long = it.original.startsWith(":(");
    const given = long ? splitMagic(it.original.slice(2, matchingParen(it.original))) : [];
    const short = /^:([/!^]*)/.exec(it.original)?.[1] ?? "";
    if (!long) for (const c of short) given.push(c === "/" ? "top" : "exclude");
    const magic = [...given.filter((m) => m !== "" && !m.startsWith("prefix:")), `prefix:${it.prefixLen}`];
    return `:(${magic.join(",")})${it.match}`;
  }

  /** Items that matched nothing, as `git add` and `ls-files --error-unmatch` report them. */
  unused(used: Set<number>): PathspecItem[] {
    const none = !this.items.some((it, i) => !it.exclude && used.has(i));
    return this.items.filter((it, i) => (it.exclude ? none : !used.has(i)));
  }
}

/** How much of the prefix a relative path does not leave again. */
function keptPrefix(prefix: BStr, rest: BStr): number {
  const dirs = prefix.split("/").slice(0, -1);
  let at = dirs.length;
  let least = at;
  for (const part of rest.split("/")) {
    if (part === "..") least = Math.min(least, --at);
    else if (part !== "" && part !== ".") at++;
  }
  return dirs.slice(0, Math.max(0, least)).reduce((n, d) => n + d.length + 1, 0);
}

function matchingParen(s: BStr): number {
  for (let i = 2; i < s.length; i++) {
    if (s[i] === "\\") i++;
    else if (s[i] === ")") return i;
  }
  return -1;
}

function splitMagic(s: BStr): BStr[] {
  const out: BStr[] = [];
  let cur = "";
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "\\" && i + 1 < s.length) cur += s[i]! + s[++i]!;
    else if (s[i] === ",") {
      out.push(cur);
      cur = "";
    } else cur += s[i];
  }
  out.push(cur);
  return out;
}

/** Fold "." and ".." in a relative path; null when it climbs out. */
export function normalize(p: BStr): BStr | null {
  const out: BStr[] = [];
  for (const c of p.split("/")) {
    if (c === "" || c === ".") continue;
    if (c === "..") {
      if (out.length === 0) return null;
      out.pop();
    } else out.push(c);
  }
  return out.join("/");
}

