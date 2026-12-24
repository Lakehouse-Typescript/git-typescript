import type { Repository } from "../repository.js";
import type { Config } from "../config/config.js";
import type { Context } from "../context.js";
import type { Index } from "../index/index.js";
import { DEFAULT_MARKER_SIZE } from "../merge/merge3.js";
import type { Oid } from "../objects/hash.js";
import type { TreeEntry } from "../objects/tree.js";
import { isDir, isLnk, type Stat } from "../platform/types.js";
import { bin, type BStr } from "../util/bytes.js";
import { revisions } from "../revision/parse.js";
import { checkedOutCommit } from "../submodule/repo.js";
import { fatal, isErrno, strerror } from "../util/errors.js";
import { readText } from "../util/fsutil.js";
import { isAbs, resolve } from "../util/paths.js";
import { unquoteC } from "../util/quote.js";
import { hasGlob, wildmatch } from "../util/wildmatch.js";

/** true: set, false: unset with "-", string: value. Absent from a map: unspecified. */
export type AttrValue = true | false | BStr;

interface Rule {
  macro: BStr | null;
  pattern: BStr;
  dirOnly: boolean;
  /** Pattern without a slash: compare with the last path component. */
  base: boolean;
  glob: boolean;
  attrs: [BStr, AttrValue | null][];
}

export const validName = (n: BStr): boolean => /^[A-Za-z0-9_.][A-Za-z0-9_.-]*$/.test(n);

function parseAttrs(text: BStr, complain: (m: string) => void): [BStr, AttrValue | null][] | null {
  const out: [BStr, AttrValue | null][] = [];
  for (const w of text.split(/[ \t\r]+/)) {
    if (w === "") continue;
    let name = w;
    let v: AttrValue | null = true;
    const eq = w.indexOf("=");
    if (eq >= 0) {
      name = w.slice(0, eq);
      v = w.slice(eq + 1);
    }
    if (w[0] === "-" || w[0] === "!") {
      name = name.slice(1);
      v = w[0] === "-" ? false : null;
    }
    if (!validName(name) || name.startsWith("builtin_")) {
      complain(`${name} is not a valid attribute name`);
      return null;
    }
    out.push([name, v]);
  }
  return out;
}

export function parseAttributes(text: BStr, source: BStr, macrosOk: boolean, ctx: Pick<Context, "err" | "warning">): Rule[] {
  const rules: Rule[] = [];
  if (text.startsWith("\xef\xbb\xbf")) text = text.slice(3);
  let no = 0;
  for (const line0 of text.split("\n")) {
    no++;
    if (line0.length >= 2048) {
      ctx.warning(`ignoring overly long attributes line ${no}`);
      continue;
    }
    const line = line0.replace(/^[ \t\r]+/, "");
    if (line === "" || line[0] === "#") continue;
    let pattern: BStr;
    let rest: BStr;
    const q = line[0] === '"' ? unquoteC(line) : null;
    if (q) {
      pattern = q.value;
      rest = line.slice(q.end);
    } else {
      const m = /^[^ \t\r]+/.exec(line)!;
      pattern = m[0];
      rest = line.slice(pattern.length);
    }
    const complain = (what: string): void => ctx.err(`${what}: ${source}:${no}\n`);
    let macro: BStr | null = null;
    if (pattern.startsWith("[attr]") && pattern !== "[attr]") {
      if (!macrosOk) {
        complain(`${line} not allowed`);
        continue;
      }
      macro = pattern.slice(6);
      if (!validName(macro) || macro.startsWith("builtin_")) {
        complain(`${macro} is not a valid attribute name`);
        continue;
      }
    }
    const attrs = parseAttrs(rest, complain);
    if (!attrs) continue;
    if (macro === null && pattern[0] === "!") {
      ctx.warning("Negative patterns are ignored in git attributes\nUse '\\!' for literal leading exclamation.");
      continue;
    }
    if (macro !== null) {
      rules.push({ macro, pattern: "", dirOnly: false, base: false, glob: false, attrs });
      continue;
    }
    const dirOnly = pattern.endsWith("/");
    if (dirOnly) pattern = pattern.slice(0, -1);
    const base = !pattern.includes("/");
    if (pattern[0] === "/") pattern = pattern.slice(1);
    rules.push({ macro: null, pattern, dirOnly, base, glob: hasGlob(pattern), attrs });
  }
  return rules;
}

const BUILTIN: Rule[] = [
  { macro: "binary", pattern: "", dirOnly: false, base: false, glob: false, attrs: [["diff", false], ["merge", false], ["text", false]] },
];

export type AttrDirection = "checkin" | "checkout" | "index";

/** Outside of a repository only the files of the user and the system count. */
export interface NoRepository {
  ctx: Context;
  config: Config;
}

/** The attribute files of the machine and of the user. */
export function attributeFiles(ctx: Context, config: Config): { system: BStr | null; user: BStr | null } {
  const system = ctx.envBool("GIT_ATTR_NOSYSTEM", false) ? null : "/etc/gitattributes";
  return { system, user: config.path("core.attributesfile", ctx) ?? ctx.xdgConfig("attributes") };
}

/** What is at a path, with a warning when we may not know. */
export function lookAt(ctx: Context, path: BStr, shown: BStr): Stat | null {
  try {
    return ctx.fs.lstat(path);
  } catch (e) {
    if (!isErrno(e, "EACCES")) throw e;
    ctx.warning(`unable to access '${shown}': ${strerror(e)}`);
    return null;
  }
}

/** Where .gitattributes blobs are looked up by path. */
export interface AttributeIndex {
  peek(path: BStr, stage?: number): { mode: number; oid: Oid } | null;
}

const OBJECT_MODE = "builtin_objectmode";

/** Answers "which attributes does this path have", reading .gitattributes files on the way. */
export class Attributes {
  private readonly dirs = new Map<BStr, Rule[]>();
  private readonly outer: Rule[] = [];
  private readonly info: Rule[];
  private readonly icase: boolean;
  private tree: Oid | null | undefined;
  private readonly memo = new Map<BStr, Map<BStr, AttrValue>>();
  private readonly repo: Repository | null;
  private readonly ctx: Context;
  private readonly names = new Set<BStr>();
  /** What --attr-source said. */
  private readonly named: BStr | undefined;
  /** Directory of the .gitattributes files, null when there is none to look at. */
  private root: BStr | null;

  constructor(
    place: Repository | NoRepository,
    /** Where .gitattributes files are looked up first. */
    readonly direction: AttrDirection = "checkin",
    private readonly index: () => AttributeIndex | null = "odb" in place ? lazyIndex(place) : () => null,
    treeish: Oid | null = null,
  ) {
    const { ctx, config } = place;
    this.ctx = ctx;
    this.repo = "odb" in place ? place : null;
    this.root = this.repo?.filesRoot ?? null;
    this.icase = config.bool("core.ignorecase", false);
    const load = (p: BStr | null, shown = p): Rule[] => {
      if (!p) return [];
      const t = readText(ctx.fs, p);
      return t === null ? [] : parseAttributes(t, shown!, true, ctx);
    };
    this.outer.push(...BUILTIN);
    const top = this.repo?.workTree ?? ctx.cwd;
    const files = attributeFiles(ctx, config);
    for (const f of [files.system, files.user]) if (f) this.outer.push(...load(resolve(top, f), f));
    this.info = this.repo ? load(this.repo.gitPath("info/attributes"), this.repo.shownGitPath("info/attributes")) : [];
    this.named = ctx.env["GIT_ATTR_SOURCE"];
    this.tree = treeish ?? undefined;
  }

  /** For files by the names that the user gave them, which start where the user is. */
  static asNamed(place: Repository | NoRepository): Attributes {
    const a = new Attributes(place);
    a.root = place.ctx.cwd;
    return a;
  }

  /** Complain at once when the chosen tree is of no use, not only when a path needs it. */
  checkSource(): void {
    this.source();
  }

  /** Tree to read all .gitattributes files from, named by --attr-source or attr.tree. */
  private source(): Oid | null {
    if (this.tree !== undefined) return this.tree;
    const { repo, named } = this;
    if (named !== undefined && (!repo || repo.layout.absent)) throw fatal("cannot use --attr-source or GIT_ATTR_SOURCE without repo");
    const name = named ?? repo?.config.get("attr.tree") ?? null;
    if (name === null || !repo) return (this.tree = null);
    const f = revisions(repo).find(name, { want: "treeish", quiet: true });
    const tree = f ? repo.peelTo(f.oid, "tree") : null;
    if (tree === null && named !== undefined) throw fatal("bad --attr-source or GIT_ATTR_SOURCE");
    return (this.tree = tree);
  }

  private fromTree(repo: Repository, tree: Oid, dir: BStr): BStr | null {
    const e = this.folder(repo, tree, dir)?.get(".gitattributes");
    return e && (e.mode & 0o170000) === 0o100000 ? bin(repo.blob(e.oid)) : null;
  }
  /** What a directory of that tree holds: other directories and the attributes. `dir` ends in a slash, or is "". */
  private folder(repo: Repository, tree: Oid, dir: BStr): Map<BStr, TreeEntry> | null {
    const known = this.folders.get(dir);
    if (known !== undefined) return known;
    const cut = dir.lastIndexOf("/", dir.length - 2) + 1;
    const id = dir === "" ? repo.peelTo(tree, "tree") : (this.folder(repo, tree, dir.slice(0, cut))?.get(dir.slice(cut, -1))?.oid ?? null);
    const list = id === null ? null : repo.tree(id).filter((e) => isDir(e.mode) || e.name === ".gitattributes");
    const folder = list && new Map(list.map((e): [BStr, TreeEntry] => [e.name, e]));
    this.folders.set(dir, folder);
    return folder;
  }
  private readonly folders = new Map<BStr, Map<BStr, TreeEntry> | null>();
  private fromIndex(repo: Repository, dir: BStr): BStr | null {
    const ix = this.index();
    const p = `${dir}.gitattributes`;
    const e = ix?.peek(p) ?? ix?.peek(p, 2) ?? null;
    if (!e || (e.mode & 0o170000) !== 0o100000) return null;
    const o = repo.odb.tryRead(e.oid);
    return o ? bin(o.data) : null;
  }
  private fromFile({ ctx }: Repository, dir: BStr): BStr | null {
    if (this.root === null) return null;
    const p = isAbs(dir) ? `${dir}.gitattributes` : `${this.root}/${dir}.gitattributes`;
    const st = lookAt(ctx, p, `${dir}.gitattributes`);
    if (!st) return null;
    if ((st.mode & 0o170000) === 0o120000) {
      ctx.warning(`unable to access '${dir}.gitattributes': Too many levels of symbolic links`);
      return null;
    }
    return readText(ctx.fs, p);
  }

  private rulesIn(dir: BStr): Rule[] {
    const { repo } = this;
    const source = this.source();
    if (!repo) return [];
    let r = this.dirs.get(dir);
    if (!r) {
      let t: BStr | null;
      if (source !== null) t = this.fromTree(repo, source, dir);
      else if (this.root === null || this.direction === "index") t = this.fromIndex(repo, dir);
      else if (this.direction === "checkout") t = this.fromIndex(repo, dir) ?? this.fromFile(repo, dir);
      else t = this.fromFile(repo, dir) ?? this.fromIndex(repo, dir);
      r = t === null ? [] : parseAttributes(t, `${dir}.gitattributes`, dir === "", repo.ctx);
      this.dirs.set(dir, r);
    }
    return r;
  }

  private matches(r: Rule, rel: BStr, base: BStr, isDir: boolean): boolean {
    if (r.dirOnly && !isDir) return false;
    const t = r.base ? base : rel;
    if (!r.glob) return this.icase ? r.pattern.toLowerCase() === t.toLowerCase() : r.pattern === t;
    return wildmatch(r.pattern, t, { pathname: !r.base, ignoreCase: this.icase });
  }

  /** All attributes of a path; directories are given with a trailing slash. */
  all(path: BStr): Map<BStr, AttrValue> {
    const memo = this.memo.get(path);
    if (memo) return memo;
    const isDir = path.endsWith("/");
    const p = isDir ? path.slice(0, -1) : path;
    const base = p.slice(p.lastIndexOf("/") + 1);
    const seen = new Map<BStr, AttrValue | null>();
    const macros = new Map<BStr, [BStr, AttrValue | null][]>();
    const layers: { rules: Rule[]; dir: BStr }[] = [{ rules: this.info, dir: "" }];
    for (let end = p.lastIndexOf("/"); end >= 0; end = end > 0 ? p.lastIndexOf("/", end - 1) : -1) {
      layers.push({ rules: this.rulesIn(p.slice(0, end + 1)), dir: p.slice(0, end + 1) });
      if (end === 0) break;
    }
    layers.push({ rules: this.rulesIn(""), dir: "" }, { rules: this.outer, dir: "" });
    // Later definitions win, so collect macros from the strongest layer down.
    for (const l of layers) {
      for (let i = l.rules.length - 1; i >= 0; i--) {
        const r = l.rules[i]!;
        if (r.macro !== null && !macros.has(r.macro)) macros.set(r.macro, r.attrs);
      }
    }
    const apply = (attrs: [BStr, AttrValue | null][]): void => {
      for (let i = attrs.length - 1; i >= 0; i--) {
        const [n, v] = attrs[i]!;
        if (seen.has(n)) continue;
        seen.set(n, v);
        const m = macros.get(n);
        if (m && v === true) apply(m);
      }
    };
    for (const l of layers) {
      const rel = p.slice(l.dir.length);
      for (let i = l.rules.length - 1; i >= 0; i--) {
        const r = l.rules[i]!;
        if (r.macro === null && this.matches(r, rel, base, isDir)) apply(r.attrs);
      }
    }
    const out = new Map<BStr, AttrValue>();
    for (const [k, v] of seen) if (v !== null) out.set(k, v);
    if (this.memo.size > 20000) this.memo.clear();
    this.memo.set(path, out);
    return out;
  }

  get(path: BStr, name: BStr): AttrValue | undefined {
    const all = this.all(path);
    return name === OBJECT_MODE ? this.modeOf(path) : all.get(name);
  }

  /** How long the markers around conflicts in a file are. */
  markerSize(path: BStr): number {
    const v = this.get(path, "conflict-marker-size");
    if (typeof v !== "string") return DEFAULT_MARKER_SIZE;
    const n = /^[ \t]*[-+]?\d+$/.test(v) ? Number(v) : NaN;
    if (Math.abs(n) < 2 ** 31) return n > 0 ? n : DEFAULT_MARKER_SIZE;
    this.ctx.warning(`invalid marker-size '${v}', expecting an integer`);
    return DEFAULT_MARKER_SIZE;
  }

  /** `all` in the order in which the names turn up in the files. */
  listed(path: BStr): [BStr, AttrValue][] {
    const all = this.all(path);
    const learn = (rules: readonly Rule[]): void => {
      for (const r of rules) {
        if (r.macro !== null) this.names.add(r.macro);
        for (const [n] of r.attrs) this.names.add(n);
      }
    };
    learn(this.outer);
    learn(this.rulesIn(""));
    learn(this.info);
    for (let end = path.indexOf("/"); end >= 0; end = path.indexOf("/", end + 1)) learn(this.rulesIn(path.slice(0, end + 1)));
    return [...this.names].flatMap((n): [BStr, AttrValue][] => (all.has(n) ? [[n, all.get(n)!]] : []));
  }

  /** The mode git gives a file, as an attribute. */
  private modeOf(path: BStr): BStr | undefined {
    const { repo } = this;
    if (!repo) return undefined;
    if (path.endsWith("/")) path = path.slice(0, -1);
    const e = this.index()?.peek(path);
    const octal = (mode: number): BStr => mode.toString(8).padStart(6, "0");
    if (this.direction === "index" || repo.workTree === null) return e ? octal(e.mode) : undefined;
    if (this.direction === "checkout" && e) return octal(e.mode);
    const { fs } = repo.ctx;
    let st;
    try {
      st = fs.lstat(`${repo.workTree}/${path}`);
    } catch (x) {
      throw fatal(`unable to stat '${path}': ${strerror(x)}`);
    }
    if (!st) throw fatal(`unable to stat '${path}': No such file or directory`);
    if (isDir(st.mode)) return checkedOutCommit(repo, path) !== null ? "160000" : "040000";
    return octal(isLnk(st.mode) ? 0o120000 : st.mode & 0o100 ? 0o100755 : 0o100644);
  }
}

/** The index if the command uses it, or in any case with `always`. */
export function lazyIndex(repo: Repository, always = false): () => Index | null {
  let ix: Index | null | undefined;
  return () => {
    if (!always && !repo.usesIndex) return null;
    if (ix === undefined) {
      try {
        ix = repo.readIndex();
      } catch {
        ix = null;
      }
    }
    return ix;
  };
}
