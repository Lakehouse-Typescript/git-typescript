import { Config, parseBool, type ConfigEntry } from "../config/config.js";
import type { SubmoduleIgnore } from "../diff/options.js";
import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { bin, type BStr } from "../util/bytes.js";
import { fatal, isMissing, strerror } from "../util/errors.js";
import { exists } from "../util/fsutil.js";
import { Pathspec } from "../worktree/pathspec.js";
import { checkSubmoduleUrl, looksLikeOption } from "./url.js";

/** What .gitmodules says about submodules, overlaid with the repository's own configuration. */

export interface UpdateStrategy {
  type: "checkout" | "rebase" | "merge" | "none" | "command";
  /** Shell command for "command", without the leading "!". */
  command?: BStr;
}
export type RecurseMode = "yes" | "no" | "on-demand";

export interface Submodule {
  readonly name: BStr;
  path: BStr | null;
  url: BStr | null;
  branch: BStr | null;
  update: UpdateStrategy | null;
  ignore: SubmoduleIgnore | null;
  /** What the configuration says instead, when it makes no sense. */
  badIgnore: BStr | null;
  fetchRecurse: RecurseMode | null;
  shallow: boolean | null;
}

/** Names become directories below the git directory, so ".." has no place in them. */
export function validSubmoduleName(name: BStr): boolean {
  return name !== "" && !name.split(/[/\\]/).includes("..");
}

export function parseUpdateStrategy(v: BStr): UpdateStrategy | null {
  if (v === "checkout" || v === "rebase" || v === "merge" || v === "none") return { type: v };
  return v[0] === "!" ? { type: "command", command: v.slice(1) } : null;
}
export function showUpdateStrategy(u: UpdateStrategy): BStr {
  return u.type === "command" ? "!" + (u.command ?? "") : u.type;
}

export function parseRecurse(v: BStr | null): RecurseMode | null {
  const b = parseBool(v);
  if (b !== null) return b ? "yes" : "no";
  return v === "on-demand" ? "on-demand" : null;
}

/** Submodules by name and by path, in the order .gitmodules lists them. */
export class SubmoduleList {
  private readonly names = new Map<BStr, Submodule>();
  private readonly paths = new Map<BStr, Submodule>();
  /** How many submodules to work on at once, as .gitmodules suggests. */
  fetchJobs: number | null = null;

  constructor(private readonly repo: Repository) {}

  get all(): Submodule[] {
    return [...this.names.values()];
  }
  byName(name: BStr): Submodule | null {
    return this.names.get(name) ?? null;
  }
  byPath(path: BStr): Submodule | null {
    return this.paths.get(path.replace(/\/+$/, "")) ?? null;
  }

  private at(name: BStr): Submodule {
    let s = this.names.get(name);
    if (!s) this.names.set(name, (s = { name, path: null, url: null, branch: null, update: null, ignore: null, badIgnore: null, fetchRecurse: null, shallow: null }));
    return s;
  }

  /** Take in the text of a .gitmodules file. */
  load(text: BStr, shown: BStr, blob: boolean): void {
    const { ctx } = this.repo;
    const c = new Config();
    c.loadText(text, { scope: "submodule", path: "", shown }, blob ? "submodule-blob" : "file", ctx, null);
    for (const e of c.entries) this.entry(e, shown, blob);
  }

  private entry(e: ConfigEntry, shown: BStr, blob: boolean, own = false): void {
    if (e.key === "submodule.fetchjobs") this.fetchJobs = Number(e.value) || 0;
    if (!e.key.startsWith("submodule.")) return;
    const last = e.key.lastIndexOf(".");
    if (last < 10) return;
    const { ctx } = this.repo;
    const name = e.key.slice(10, last);
    const item = e.key.slice(last + 1);
    if (!validSubmoduleName(name)) {
      ctx.warning(`ignoring suspicious submodule name: ${name}`);
      return;
    }
    const s = this.at(name);
    const need = (): BStr => {
      if (e.value !== null) return e.value;
      ctx.error(`missing value for '${e.key}'`);
      throw fatal(`bad config line ${e.line} in ${blob ? "submodule-blob" : "file"} ${shown}`, "CONFIG_INVALID");
    };
    const optionLike = (v: BStr): boolean => {
      if (!looksLikeOption(v)) return false;
      ctx.warning(`ignoring '${e.key}' which may be interpreted as a command-line option: ${v}`);
      return true;
    };
    switch (item) {
      case "path": {
        const v = need();
        if (optionLike(v)) return;
        if (s.path !== null && this.paths.get(s.path) === s) this.paths.delete(s.path);
        s.path = v.replace(/\/+$/, "");
        this.paths.set(s.path, s);
        return;
      }
      case "url": {
        const v = need();
        if (!optionLike(v)) s.url = v;
        return;
      }
      case "branch":
        s.branch = need();
        return;
      case "update": {
        const u = parseUpdateStrategy(need());
        // Commands from a file that comes with the content are never run.
        if (!u || u.type === "command") throw fatal(`invalid value for '${e.key}'`, "CONFIG_INVALID");
        s.update = u;
        return;
      }
      case "ignore": {
        const v = need();
        const known = v === "none" || v === "untracked" || v === "dirty" || v === "all";
        if (known) s.ignore = v;
        if (own) s.badIgnore = known ? null : v;
        else if (!known) ctx.warning(`Invalid parameter '${v}' for config option 'submodule.${name}.ignore'`);
        return;
      }
      case "fetchrecursesubmodules": {
        const r = parseRecurse(e.value);
        if (r === null) throw fatal(`bad ${e.key} argument: ${e.value}`, "CONFIG_INVALID");
        s.fetchRecurse = r;
        return;
      }
      case "shallow":
        s.shallow = parseBool(e.value);
        return;
    }
  }

  /** The repository's own settings win over .gitmodules. */
  overlay(config: Config): void {
    for (const e of config.entries) {
      if (!e.key.startsWith("submodule.")) continue;
      const m = /^submodule\.([^]*)\.(ignore|fetchrecursesubmodules)$/.exec(e.key);
      if (m && this.names.has(m[1]!)) this.entry(e, e.file, false, true);
    }
  }
}

interface Cached {
  list: SubmoduleList;
  text: BStr | null;
}
const current = new WeakMap<Repository, Cached>();
const byBlob = new WeakMap<Repository, Map<Oid, SubmoduleList>>();

/** Submodules as the work tree describes them, or the index or HEAD when .gitmodules is not checked out. */
export function submodules(repo: Repository): SubmoduleList {
  const have = current.get(repo);
  if (have) return have.list;
  const list = new SubmoduleList(repo);
  const src = gitmodulesText(repo);
  if (src) list.load(src.text, src.shown, src.blob);
  list.overlay(repo.config);
  current.set(repo, { list, text: src?.text ?? null });
  return list;
}
/** Read .gitmodules and the configuration again next time. */
export function forgetSubmodules(repo: Repository): void {
  current.delete(repo);
}

function gitmodulesText(repo: Repository): { text: BStr; shown: BStr; blob: boolean } | null {
  const { fs } = repo.ctx;
  if (repo.workTree !== null) {
    const p = repo.workTree + "/.gitmodules";
    const ix = repo.readIndex();
    // In the middle of a merge the file may hold anything.
    if (ix.entries[~ix.find(".gitmodules")]?.path === ".gitmodules") return null;
    if (fs.lstat(p)) {
      try {
        return { text: bin(fs.readFile(p)), shown: p, blob: false };
      } catch (e) {
        if (!isMissing(e)) repo.ctx.warning(`unable to access '${p}': ${strerror(e)}`);
        return null;
      }
    }
    const e = ix.get(".gitmodules");
    if (e && repo.odb.has(e.oid)) return { text: bin(repo.blob(e.oid)), shown: ":.gitmodules", blob: true };
  }
  const head = repo.head();
  const e = head === null ? null : repo.treeEntry(head, ".gitmodules");
  return e && (e.mode & 0o170000) === 0o100000 ? { text: bin(repo.blob(e.oid)), shown: "HEAD:.gitmodules", blob: true } : null;
}

/** Submodules as a commit or tree describes them. */
export function submodulesAt(repo: Repository, treeish: Oid): SubmoduleList {
  const e = repo.treeEntry(treeish, ".gitmodules");
  let memo = byBlob.get(repo);
  if (!memo) byBlob.set(repo, (memo = new Map()));
  const key = e && (e.mode & 0o170000) === 0o100000 ? e.oid : "";
  let l = memo.get(key);
  if (!l) {
    l = new SubmoduleList(repo);
    if (key) l.load(bin(repo.blob(key)), `${treeish}:.gitmodules`, true);
    l.overlay(repo.config);
    memo.set(key, l);
  }
  return l;
}

/** Whether git commands should care about a submodule. `name` skips the lookup. */
export function isActiveSubmodule(repo: Repository, path: BStr, name: BStr | null = submodules(repo).byPath(path)?.name ?? null): boolean {
  if (name === null) return false;
  const c = repo.config;
  const own = c.bool(`submodule.${name}.active`);
  if (own !== null) return own;
  const all = c.all("submodule.active");
  if (all.some((e) => e.value === null)) repo.ctx.error("missing value for 'submodule.active'");
  else if (all.length) {
    // Whatever the directory of the user, these start at the top.
    const top = { ctx: repo.ctx, workTree: repo.workTree, prefix: "" };
    return Pathspec.parse(top, all.map((e) => e.value!), { preferFull: true }).matches(path, true);
  }
  return c.has(`submodule.${name}.url`);
}

/** Name for a gitlink that .gitmodules does not mention, when its directory holds a repository. */
export function submoduleName(repo: Repository, path: BStr): BStr | null {
  return submodules(repo).byPath(path)?.name ?? null;
}

/** Whether .gitmodules can be changed: checked out, or never committed. */
export function gitmodulesWritable(repo: Repository): boolean {
  if (exists(repo.ctx.fs, repo.requireWorkTree() + "/.gitmodules")) return true;
  if (repo.readIndex().get(".gitmodules")) return false;
  const head = repo.head();
  return head === null || repo.treeEntry(head, ".gitmodules") === null;
}

export { checkSubmoduleUrl };
