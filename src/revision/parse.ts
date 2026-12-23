import { badVariable, missingValue } from "../config/config.js";
import { S_IFMT } from "../platform/types.js";
import type { ObjectType, Oid } from "../objects/hash.js";
import { isOid } from "../objects/hash.js";
import { splitMessage } from "../objects/commit.js";
import { MODE_TREE } from "../objects/tree.js";
import type { ReflogEntry } from "../refs/backend.js";
import { isValidRefName, LOOKUP_RULES } from "../refs/names.js";
import type { Index } from "../index/index.js";
import type { CommitNode, Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { approxidate, DATE_NORMAL, formatDate, parseDate } from "../util/date.js";
import { fatal, GitError } from "../util/errors.js";
import { join, normalizeAbs, relative } from "../util/paths.js";
import { posixRegExp } from "../util/regex.js";
import { mergeBases, newestFirst } from "./graph.js";

/** Names for objects: refs, reflog entries, ids, and the operators that walk from one to another. */

/** What kind of object the caller needs; settles ambiguous short ids. */
export type Wanted = "commit" | "committish" | "tree" | "treeish" | "blob";

export interface Found {
  oid: Oid;
  /** For `tree:path` and `:path`. */
  mode?: number;
  path?: BStr;
  /** The tree a path was looked up in. */
  tree?: Oid;
}
export interface FindOptions {
  want?: Wanted;
  /** Do not explain or warn. */
  quiet?: boolean;
  /** Full ids are what they are, also when a ref has such a name. */
  idsOnly?: boolean;
  /** Even a quiet search reports an object of another type than asked for. */
  mistyped?: boolean;
  /** Index for `:path`; read from disk when missing. */
  index?: Index;
}

export interface RefMatch {
  /** Full name, after following symbolic refs unless asked not to. */
  ref: BStr;
  /** Name as found, before following symbolic refs. */
  name: BStr;
  oid: Oid;
  /** How many rules matched; more than one is ambiguous. */
  count: number;
}

const DEFAULT_ABBREV = 7;
const MIN_ABBREV = 4;

export class Revisions {
  constructor(readonly repo: Repository) {}

  // ---- branch shorthands

  /** The nth branch (or detached commit) checked out before this one. */
  previousBranch(n: number): BStr | null {
    let left = n;
    const log = this.repo.refs.reflog("HEAD");
    for (let i = log.length - 1; i >= 0; i--) {
      const m = /^checkout: moving from (.*) to /.exec(log[i]!.message);
      if (m && --left === 0) return m[1]!;
    }
    return null;
  }

  /**
   * Replace a leading `@`, `@{-n}`, or trailing `@{upstream}` / `@{push}` by the
   * ref it stands for. Local branches come back short, others in full.
   */
  expandBranch(name: BStr, o: { local?: boolean; remote?: boolean } = {}): BStr | null {
    const any = !o.local && !o.remote;
    let m = /^@\{-(\d+)\}/.exec(name);
    if (m && Number(m[1]) > 0 && !o.remote) {
      const b = this.previousBranch(Number(m[1]));
      if (b === null) return null;
      const rest = name.slice(m[0].length);
      return rest === "" ? b : (this.expandBranch(b + rest, o) ?? b + rest);
    }
    if (name === "@") return any ? "HEAD" : null;
    m = /^(.*?)@\{(u|upstream|p|push)\}/i.exec(name);
    if (m && !m[1]!.includes(":")) {
      const base = m[1] === "" || m[1] === "@" || m[1] === "HEAD" ? null : o.remote ? m[1]! : (this.expandBranch(m[1]!) ?? m[1]!);
      const full = /^p/i.test(m[2]!) ? this.push(base) : this.upstream(base);
      const rest = name.slice(m[0].length);
      if (any) return full + rest;
      const kind = o.local ? "refs/heads/" : "refs/remotes/";
      return full.startsWith(kind) ? full.slice(kind.length) + rest : null;
    }
    return null;
  }

  private branchOf(short: BStr | null): BStr | null {
    if (short !== null) return short;
    const h = this.repo.headRef();
    return h?.startsWith("refs/heads/") ? h.slice(11) : null;
  }

  /** Full name of the tracking ref for a branch (null: the current one). Throws with git's explanation. */
  upstream(short: BStr | null): BStr {
    const b = this.branchOf(short);
    if (b === null) throw fatal("HEAD does not point to a branch", "REF_NOT_FOUND");
    if (!this.repo.refs.exists("refs/heads/" + b)) throw fatal(`no such branch: '${b}'`, "REF_NOT_FOUND");
    return this.configuredUpstream(b);
  }
  /** The same for a branch that need not exist yet. */
  configuredUpstream(b: BStr): BStr {
    const r = this.repo.config.get(`branch.${b}.remote`);
    const merge = this.repo.config.get(`branch.${b}.merge`);
    if (merge === null || r === null) throw fatal(`no upstream configured for branch '${b}'`, "REF_NOT_FOUND");
    const t = this.tracking(r, merge);
    if (t === null) throw fatal(`upstream branch '${merge}' not stored as a remote-tracking branch`, "REF_NOT_FOUND");
    return t;
  }
  tryUpstream(short: BStr | null): BStr | null {
    try {
      return this.upstream(short);
    } catch {
      return null;
    }
  }

  /** Where a remote's ref is kept here, following its fetch refspecs. */
  tracking(remote: BStr, ref: BStr, kind: "fetch" | "push" = "fetch"): BStr | null {
    if (remote === ".") return ref;
    for (const s of this.repo.config.list(`remote.${remote}.${kind}`, true)) {
      const m = mapRefspec(s, ref);
      if (m !== null) return m;
    }
    return null;
  }

  /** Remote that `git push` would use for a branch; null when nothing in the configuration says. */
  pushRemote(short: BStr): BStr | null {
    const c = this.repo.config;
    return c.get(`branch.${short}.pushremote`) ?? c.get("remote.pushdefault") ?? c.get(`branch.${short}.remote`);
  }

  /** Destination that the remote's push refspecs give to a branch. `none` when there are no refspecs. */
  pushRefspec(short: BStr): { to: BStr | null; none: boolean } {
    const specs = this.repo.config.list(`remote.${this.pushRemote(short) ?? "origin"}.push`, true);
    const full = "refs/heads/" + short;
    for (const s of specs) {
      const src = s.slice(s.startsWith("+") ? 1 : 0, Math.max(0, s.indexOf(":")));
      const to = src === full || src.includes("*") ? mapRefspec(s, full) : null;
      if (to !== null) return { to, none: false };
    }
    return { to: null, none: specs.length === 0 };
  }

  /** Full name of the ref that follows where `git push` would send the branch. */
  push(short: BStr | null): BStr {
    const c = this.repo.config;
    const b = this.branchOf(short);
    if (b === null) throw fatal("HEAD does not point to a branch", "REF_NOT_FOUND");
    const remote = this.pushRemote(b) ?? "origin";
    const full = "refs/heads/" + b;
    const track = (r: BStr): BStr => {
      const t = remote === "." ? null : this.tracking(remote, r);
      if (t === null) throw fatal(`push destination '${r}' on remote '${remote}' has no local tracking branch`, "REF_NOT_FOUND");
      return t;
    };
    const spec = this.pushRefspec(b);
    if (spec.to !== null) return track(spec.to);
    if (!spec.none) throw fatal(`push refspecs for '${remote}' do not include '${b}'`, "REF_NOT_FOUND");
    if (c.bool(`remote.${remote}.mirror`, false)) return track(full);
    const how = this.pushDefault;
    if (how === "nothing") throw fatal("push has no destination (push.default is 'nothing')", "REF_NOT_FOUND");
    if (how === "matching" || how === "current") return track(full);
    if (how === "upstream" || how === "tracking") return this.upstream(b);
    // A branch pushed to another place than it is fetched from goes there under its own name.
    if (remote !== (c.get(`branch.${b}.remote`) ?? "origin")) return track(full);
    const up = this.upstream(b);
    if (up !== track(full)) throw fatal("cannot resolve 'simple' push to a single destination", "REF_NOT_FOUND");
    return up;
  }
  tryPush(short: BStr | null): BStr | null {
    void this.pushDefault;
    try {
      return this.push(short);
    } catch (e) {
      if (e instanceof GitError) return null;
      throw e;
    }
  }
  private get pushDefault(): BStr {
    const e = this.repo.config.entry("push.default");
    if (!e) return "simple";
    if (e.value === null) throw missingValue(e);
    if (!["nothing", "matching", "simple", "upstream", "tracking", "current"].includes(e.value)) {
      this.repo.ctx.error(`malformed value for push.default: ${e.value}`);
      this.repo.ctx.error("must be one of nothing, matching, simple, upstream or current");
      throw badVariable(e);
    }
    return e.value;
  }

  // ---- refs

  /** Expand a short ref name by the usual rules. */
  findRef(short: BStr, o: { warn?: boolean; noDeref?: boolean } = {}): RefMatch | null {
    const name = this.tryExpand(short) ?? short;
    let hit: RefMatch | null = null;
    let count = 0;
    for (const rule of LOOKUP_RULES) {
      const full = rule(name);
      if (!isValidRefName(full, { onelevel: true })) continue;
      const r = this.repo.refs.resolve(full);
      if (!r) continue;
      if (r.oid === null) {
        if (r.chain.length && o.warn && full !== "HEAD") this.repo.ctx.warning(`ignoring dangling symref ${full}`);
        continue;
      }
      count++;
      hit ??= { ref: o.noDeref ? full : r.name, name: full, oid: r.oid, count: 0 };
      if (!this.warnAmbiguous) break;
    }
    if (hit) hit.count = count;
    return hit;
  }
  private tryExpand(name: BStr): BStr | null {
    if (!name.includes("@")) return null;
    return this.expandBranch(name);
  }
  private get warnAmbiguous(): boolean {
    return this.repo.config.bool("core.warnambiguousrefs", true);
  }

  /** The ref whose reflog `short` names, preferring one that has a log. */
  findLog(short: BStr): RefMatch | null {
    const name = this.tryExpand(short) ?? short;
    let hit: RefMatch | null = null;
    let count = 0;
    for (const rule of LOOKUP_RULES) {
      const full = rule(name);
      const r = this.repo.refs.resolve(full);
      if (!r || r.oid === null) continue;
      let ref: BStr;
      if (this.repo.refs.hasReflog(full)) ref = full;
      else if (r.name !== full && this.repo.refs.hasReflog(r.name)) ref = r.name;
      else continue;
      count++;
      hit ??= { ref, name: full, oid: r.oid, count: 0 };
      if (!this.warnAmbiguous) break;
    }
    if (hit) hit.count = count;
    return hit;
  }

  // ---- short ids

  /** Objects whose id starts with `hex`, narrowed to the wanted kind when that helps. */
  expandShort(hex: string, want?: Wanted): Oid[] {
    const all = [...new Set(this.repo.odb.expand(hex.toLowerCase()))].sort();
    if (all.length < 2) return all;
    const kind = want ?? this.disambiguate();
    if (!kind) return all;
    const good = all.filter((o) => this.isKind(o, kind));
    return good.length ? good : all;
  }
  private disambiguate(): Wanted | undefined {
    const v = this.repo.config.get("core.disambiguate");
    if (v === null || v === "none") return undefined;
    if (["commit", "committish", "tree", "treeish", "blob"].includes(v)) return v as Wanted;
    this.repo.ctx.error(`unknown hint type for 'core.disambiguate': ${v}`);
    throw fatal(`bad config variable 'core.disambiguate'`, "CONFIG_INVALID");
  }
  private isKind(oid: Oid, k: Wanted): boolean {
    const t = this.repo.odb.typeOf(oid);
    if (t === null) return false;
    if (k === "commit" || k === "tree" || k === "blob") return t === k;
    if (k === "committish") return t === "commit" || (t === "tag" && this.peeled(oid)?.type === "commit");
    if (t === "tree" || t === "commit") return true;
    const p = t === "tag" ? this.peeled(oid)?.type : null;
    return p === "commit" || p === "tree";
  }
  private peeled(oid: Oid): { oid: Oid; type: ObjectType } | null {
    const o = this.repo.peelTag(oid);
    const t = o === null ? null : this.repo.odb.typeOf(o);
    return o !== null && t !== null ? { oid: o, type: t } : null;
  }

  private explainAmbiguous(hex: string, list: Oid[]): void {
    const { repo } = this;
    repo.ctx.error(`short object ID ${hex} is ambiguous`);
    const rank: Record<string, number> = { tag: 0, commit: 1, tree: 2, blob: 3 };
    const rows = list.map((oid) => ({ oid, type: repo.odb.typeOf(oid) }));
    rows.sort((a, b) => (rank[a.type ?? ""] ?? -1) - (rank[b.type ?? ""] ?? -1) || (a.oid < b.oid ? -1 : 1));
    let s = "The candidates are:\n";
    for (const { oid, type: seen } of rows) {
      const type = seen ?? repo.odb.typeOf(oid);
      let line = `  ${this.abbrev(oid)} `;
      if (type === null) line += "[bad object]";
      else if (type === "commit") {
        const c = repo.commit(oid);
        const d = /> (\d+) ([+-]\d+)$/.exec(c.committer) ?? /> (\d+) ([+-]\d+)$/.exec(c.author);
        const a = /> (\d+) ([+-]\d+)$/.exec(c.author) ?? d;
        line += `commit ${a ? formatDate({ time: Number(a[1]), tz: Number(a[2]) }, { ...DATE_NORMAL, type: "short" }, repo.ctx.clock) : ""} - ${splitMessage(c.message).subject}`;
      } else if (type === "tag") {
        const raw = repo.odb.read(oid).data;
        let text = "";
        for (const b of raw) text += String.fromCharCode(b);
        const name = /^tag (.*)$/m.exec(text)?.[1];
        const d = /^tagger .*> (\d+) ([+-]\d+)$/m.exec(text);
        line += name === undefined ? "[bad tag, could not parse it]" : `tag ${d ? formatDate({ time: Number(d[1]), tz: Number(d[2]) }, { ...DATE_NORMAL, type: "short" }, repo.ctx.clock) : ""} - ${name}`;
      } else line += type;
      s += line + "\n";
    }
    repo.ctx.hint(s.replace(/\n$/, ""));
  }

  /** Default number of digits for this repository, from core.abbrev and its size. */
  get defaultAbbrev(): number {
    const e = this.repo.config.entry("core.abbrev");
    const hexsz = this.repo.algo.hexsz;
    if (e && e.value?.toLowerCase() !== "auto") {
      if (/^(false|no|off)$/i.test(e.value ?? "")) return hexsz;
      const n = this.repo.config.int("core.abbrev", DEFAULT_ABBREV);
      if (n < MIN_ABBREV) throw badVariable(e, `abbrev length out of range: ${n}`);
      return Math.min(n, hexsz);
    }
    let count = 0;
    for (const p of this.repo.odb.packs()) count += p.count;
    let bits = 0;
    while (count > 0) {
      bits++;
      count = Math.floor(count / 2);
    }
    return Math.max(Math.ceil(bits / 2), DEFAULT_ABBREV);
  }
  /** Shortest unique prefix of at least `len` digits (default: core.abbrev). */
  abbrev(oid: Oid, len: number | null = null): string {
    let n = len === null || len < 0 ? this.defaultAbbrev : Math.max(len, MIN_ABBREV);
    if (len === 0) return oid;
    const hexsz = this.repo.algo.hexsz;
    if (n >= hexsz) return oid;
    for (; n < hexsz; n++) {
      const l = this.repo.odb.expand(oid.slice(0, n));
      if (l.length === 0 || (l.length === 1 && l[0] === oid) || l.every((x) => x === oid)) return oid.slice(0, n);
      // Jump straight past the longest shared prefix.
      let shared = n;
      for (const o of l) {
        if (o === oid) continue;
        let k = n;
        while (k < hexsz && o[k] === oid[k]) k++;
        shared = Math.max(shared, k);
      }
      n = shared;
    }
    return oid;
  }

  // ---- expressions

  /** Look up any object name; null when it names nothing. */
  find(spec: BStr, o: FindOptions = {}): Found | null {
    const oid = this.single(spec, o);
    if (oid !== null) return { oid };
    if (spec.startsWith(":")) {
      if (spec.startsWith(":/") && spec.length > 2) {
        const hit = this.searchMessage(spec.slice(2), this.allTips());
        return hit === null ? null : { oid: hit };
      }
      const m = /^:([0-3]):/.exec(spec);
      const stage = m ? Number(m[1]) : 0;
      let path = spec.slice(m ? 3 : 1);
      path = this.relativePath(path) ?? path;
      const ix = o.index ?? this.repo.readIndex();
      const e = ix.get(path, stage) ?? this.fromSparseDir(ix, path, stage);
      return e ? { oid: e.oid, mode: e.mode, path } : null;
    }
    const at = this.place(spec, o);
    if (at === null) return null;
    const { tree, path } = at;
    const clean = path.replace(/\/+$/, "").replace(/^\/+/, path.startsWith("/") ? "/" : "");
    if (clean === "") return { oid: tree, mode: MODE_TREE, path, tree };
    const e = this.repo.treeEntry(tree, clean);
    if (!e || (path.endsWith("/") && (e.mode & S_IFMT) !== MODE_TREE)) return null;
    return { oid: e.oid, mode: e.mode, path, tree };
  }
  /** The tree and the path in it that `<tree-ish>:<path>` speaks of; there may be nothing at that path. */
  place(spec: BStr, o: FindOptions = {}): { tree: Oid; path: BStr } | null {
    const colon = topColon(spec);
    if (colon < 1) return null;
    const left = this.single(spec.slice(0, colon), { ...o, want: "treeish" });
    const tree = left === null ? null : this.repo.peelTo(left, "tree");
    if (tree === null) return null;
    const path = spec.slice(colon + 1);
    return { tree, path: this.relativePath(path) ?? path };
  }

  /** Whether the name rests on a short id that several objects share. */
  isAmbiguous(spec: BStr): boolean {
    const m = /^([0-9a-fA-F]+)[~^0-9]*$/.exec(spec);
    if (!m || m[1]!.length < MIN_ABBREV || m[1]!.length >= this.repo.algo.hexsz) return false;
    return this.expandShort(m[1]!, m[0] === m[1] ? undefined : "committish").length > 1;
  }

  private fromSparseDir(ix: Index, path: BStr, stage: number): { oid: Oid; mode: number } | null {
    if (stage !== 0 || !ix.sparse) return null;
    for (const e of ix.entries) if ((e.mode & S_IFMT) === MODE_TREE && path.startsWith(e.path)) return this.repo.treeEntry(e.oid, path.slice(e.path.length));
    return null;
  }

  /** `./x` and `../x` count from the user's directory. */
  private relativePath(path: BStr): BStr | null {
    if (!/^\.\.?\//.test(path)) return null;
    const top = this.repo.workTree;
    if (top === null || this.repo.layout.prefix === null) throw fatal("relative path syntax can't be used outside working tree", "INVALID_ARGUMENT");
    const abs = normalizeAbs(join(top, this.repo.prefix + path));
    if (abs !== top && !abs.startsWith(top === "/" ? "/" : top + "/")) throw fatal(`'${path}' is outside repository at '${top}'`, "INVALID_ARGUMENT");
    return relative(top, abs).replace(/^\.\/?/, "") + (path.endsWith("/") && abs !== top ? "/" : "");
  }

  /** Any object name; throws the usual complaint when it names nothing. */
  get(spec: BStr, o: FindOptions = {}): Oid {
    const f = this.find(spec, o);
    if (!f) throw this.unknown(spec);
    return f.oid;
  }
  commit(spec: BStr, o: FindOptions = {}): Oid {
    const c = this.tryCommit(spec, o);
    if (c === null) throw fatal(`invalid reference: ${spec}`, "REVISION_NOT_FOUND");
    return c;
  }
  tryCommit(spec: BStr, o: FindOptions = {}): Oid | null {
    const f = this.find(spec, { want: "committish", ...o });
    return f ? this.repo.peelTo(f.oid, "commit") : null;
  }
  /** The commit an object leads to; null, with an error about it, when that is something else. */
  commitOf(oid: Oid): Oid | null {
    const { repo } = this;
    const c = repo.peelTo(oid, "commit");
    if (c !== null) return c;
    const type = repo.odb.typeOf(repo.peelTag(oid) ?? oid);
    if (type !== null) repo.ctx.error(`object ${oid} is a ${type}, not a commit`);
    return null;
  }
  /** Like find(), but "A...B" stands for the merge base of the two; a side left out is HEAD. For checkout, branch and rebase --onto. */
  findOrBase(spec: BStr): Oid | null {
    const dots = spec.indexOf("...");
    if (dots < 0) return this.find(spec)?.oid ?? null;
    const [a, b] = [spec.slice(0, dots), spec.slice(dots + 3)].map((s) => this.tryCommit(s || "HEAD"));
    if (!a || !b) return null;
    const bases = mergeBases(this.repo, a, b);
    return bases.length === 1 ? bases[0]! : null;
  }
  tree(spec: BStr, o: FindOptions = {}): Oid {
    const f = this.find(spec, { want: "treeish", ...o });
    if (!f) throw fatal(`Not a valid object name ${spec}`, "REVISION_NOT_FOUND");
    const t = this.repo.peelTo(f.oid, "tree");
    if (t === null) throw fatal("not a tree object", "OBJECT_TYPE_MISMATCH");
    return t;
  }

  /** Why an argument that is neither revision nor file was refused. */
  unknown(arg: BStr): GitError {
    // Other things after a colon are for pathspecs.
    const why = /^:(?![A-Za-z0-9])/.test(arg) ? null : this.diagnose(arg);
    if (why) return why;
    return fatal(
      `ambiguous argument '${arg}': unknown revision or path not in the working tree.\nUse '--' to separate paths from revisions, like this:\n'git <command> [<revision>...] -- [<file>...]'`,
      "REVISION_NOT_FOUND",
    );
  }
  /** For `tree:path` and `:path`: what exactly is missing. */
  diagnose(spec: BStr, prefix: BStr = this.repo.prefix): GitError | null {
    const { repo } = this;
    const onDisk = (p: BStr): boolean => {
      if (repo.workTree === null) return false;
      try {
        return repo.ctx.fs.lstat(repo.abs(p)) !== null;
      } catch {
        return false;
      }
    };
    const missing = (m: string): GitError => fatal(m, "REVISION_NOT_FOUND");
    if (spec.startsWith(":") && !spec.startsWith(":/")) {
      const m = /^:([0-3]):/.exec(spec);
      const stage = m ? Number(m[1]) : 0;
      const typed = spec.slice(m ? 3 : 1);
      const path = this.relativePath(typed) ?? typed;
      const ix = repo.readIndex();
      const has = (p: BStr): number | null => {
        const e = ix.stages(p);
        if (ix.get(p)) return 0;
        const n = e.findIndex((x) => x !== null);
        return n < 0 ? null : n + 1;
      };
      const at = has(path);
      if (at !== null) return missing(`path '${path}' is in the index, but not at stage ${stage}\nhint: Did you mean ':${at}:${path}'?`);
      const full = prefix + typed;
      const at2 = prefix === "" ? null : has(full);
      if (at2 !== null) return missing(`path '${full}' is in the index, but not '${typed}'\nhint: Did you mean ':${at2}:${full}' aka ':${at2}:./${typed}'?`);
      if (onDisk(path)) return missing(`path '${path}' exists on disk, but not in the index`);
      return missing(`path '${path}' does not exist (neither on disk nor in the index)`);
    }
    const colon = spec.startsWith(":") ? -1 : topColon(spec);
    if (colon < 0) return null;
    const name = spec.slice(0, colon);
    const typed = spec.slice(colon + 1);
    const left = this.single(name, { want: "treeish", quiet: true });
    const tree = left === null ? null : repo.peelTo(left, "tree");
    if (tree === null) return missing(`invalid object name '${name}'.`);
    const path = this.relativePath(typed) ?? typed;
    if (onDisk(path)) return missing(`path '${path}' exists on disk, but not in '${name}'`);
    const full = prefix + typed;
    if (prefix !== "" && repo.treeEntry(tree, full)) return missing(`path '${full}' exists, but not '${typed}'\nhint: Did you mean '${name}:${full}' aka '${name}:./${typed}'?`);
    return missing(`path '${path}' does not exist in '${name}'`);
  }

  private typeHint(kind: string): Wanted | undefined {
    if (kind === "commit" || kind === "") return "committish";
    return kind === "tree" ? "treeish" : kind === "blob" ? "blob" : undefined;
  }

  /** A commit on the way to another one; null, with a word about it, when it is not there. */
  private readable(oid: Oid): CommitNode | null {
    const n = this.repo.tryNode(oid);
    if (!n) this.repo.ctx.error(`Could not read ${oid}`);
    return n;
  }

  /** Everything except `<tree>:<path>` and `:<path>`. */
  private single(spec: BStr, o: FindOptions): Oid | null {
    const { repo } = this;
    let m = /[~^](\d*)$/.exec(spec);
    if (m && m.index > 0) {
      const op = spec[m.index]!;
      const n = m[1] === "" ? 1 : Number(m[1]);
      if (!Number.isSafeInteger(n) || n > 0x7fffffff) return null;
      const base = this.single(spec.slice(0, m.index), { ...o, want: "committish" });
      const c = base === null ? null : o.quiet ? repo.peelTo(base, "commit") : this.commitOf(base);
      if (c === null) return null;
      if (op === "^") return n === 0 ? c : (this.readable(c)?.parents[n - 1] ?? null);
      let at: Oid = c;
      for (let i = 0; i < n; i++) {
        const p = this.readable(at)?.parents[0];
        if (p === undefined) return null;
        at = p;
      }
      return at;
    }
    if (spec.endsWith("}")) {
      const at = spec.lastIndexOf("^{");
      if (at > 0) {
        const kind = spec.slice(at + 2, -1);
        const left = spec.slice(0, at);
        const known = kind === "" || kind === "object" || ["commit", "tree", "blob", "tag"].includes(kind) || kind.startsWith("/");
        if (known) {
          const base = this.single(left, { ...o, want: kind.startsWith("/") ? "committish" : (this.typeHint(kind) ?? undefined) });
          if (base === null) return null;
          if (kind === "") return repo.peelTag(base) ?? base;
          if (kind === "object") return repo.odb.has(base) ? base : null;
          if (kind.startsWith("/")) {
            const c = repo.peelTo(base, "commit");
            if (c === null) return null;
            return kind === "/" ? c : this.searchMessage(kind.slice(1), [c]);
          }
          const r = repo.peelTo(base, kind as ObjectType);
          if (r === null && (!o.quiet || o.mistyped) && repo.odb.typeOf(base) !== null) {
            const end = repo.odb.typeOf(repo.peelTag(base) ?? base);
            repo.ctx.error(`${spec}: expected ${kind} type, but the object dereferences to ${end === "commit" ? "tree" : end} type`);
          }
          return r !== null && kind === "tree" && !repo.odb.has(r) ? null : r;
        }
      }
    }
    const basic = this.basic(spec, o);
    if (basic !== null) return basic;
    m = /^(.+)-\d+-g([0-9a-fA-F]+)$/.exec(spec);
    if (m && isValidRefName(m[1]!, { onelevel: true })) {
      const r = this.short(m[2]!, { ...o, want: "commit" });
      if (r !== null) return r;
    }
    return this.short(spec, o);
  }

  private short(hex: string, o: FindOptions): Oid | null {
    if (hex.length < MIN_ABBREV || hex.length >= this.repo.algo.hexsz || !/^[0-9a-fA-F]+$/.test(hex)) return null;
    const l = this.expandShort(hex, o.want);
    if (l.length > 1) {
      if (!o.quiet) this.explainAmbiguous(hex, l);
      return null;
    }
    return l[0] ?? null;
  }

  /** Full ids, refs, and refs with `@{...}`. */
  private basic(spec: BStr, o: FindOptions): Oid | null {
    const { repo } = this;
    if (isOid(spec.toLowerCase(), repo.algo)) {
      if (!o.quiet && !o.idsOnly && this.warnAmbiguous && repo.config.bool("advice.objectnamewarning", true) && this.findRef(spec)) {
        repo.ctx.warning(`refname '${spec}' is ambiguous.`);
        repo.ctx.err(
          "Git normally never creates a ref that ends with 40 hex characters\nbecause it will be ignored when you just specify 40-hex. These refs\nmay be created by mistake. For example,\n\n  git switch -c $br $(git rev-parse ...)\n\nwhere \"$br\" is somehow empty and a 40-hex ref is created. Please\nexamine these refs and maybe delete them. Turn this message off by\nrunning \"git config set advice.objectNameWarning false\"\n",
        );
      }
      return spec.toLowerCase();
    }
    // The last "@{" that is not one of the branch shorthands selects from a reflog.
    if (spec.endsWith("}")) {
      const at = spec.lastIndexOf("@{");
      if (at >= 0) {
        const inner = spec.slice(at + 2, -1);
        const isShorthand = /^(u|upstream|p|push)$/i.test(inner) || (at === 0 && /^-\d+$/.test(inner));
        if (!isShorthand) {
          if (/^-\d+$/.test(inner)) return null;
          return this.fromReflog(spec.slice(0, at), inner, o);
        }
      }
    }
    if (spec === "") return null;
    const m = /^@\{-(\d+)\}$/.exec(spec);
    if (m) {
      const b = this.previousBranch(Number(m[1]));
      if (b === null) return null;
      const r = this.findRef("refs/heads/" + b);
      return r ? r.oid : this.single(b, o);
    }
    const r = this.findRef(spec, { warn: !o.quiet });
    if (!r) return null;
    if (!o.quiet && this.warnAmbiguous) {
      if (r.count > 1 || (/^[0-9a-fA-F]{4,}$/.test(spec) && spec.length < repo.algo.hexsz && repo.odb.expand(spec.toLowerCase()).length > 0)) repo.ctx.warning(`refname '${spec}' is ambiguous.`);
    }
    return r.oid;
  }

  private fromReflog(name: BStr, inner: BStr, o: FindOptions): Oid | null {
    const { repo } = this;
    let ref: BStr;
    let tip: Oid | null;
    if (name === "") {
      ref = repo.headRef() ?? "HEAD";
      const r = this.findLog(ref);
      tip = r?.oid ?? repo.refs.oid(ref);
      if (!r && tip === null) return null;
    } else {
      const r = this.findLog(name);
      if (r) {
        if (r.count > 1 && !o.quiet) repo.ctx.warning(`refname '${name}' is ambiguous.`);
        ref = r.ref;
        tip = r.oid;
      } else {
        const p = this.findRef(name);
        if (!p) return null;
        ref = p.ref;
        tip = p.oid;
      }
    }
    const log = repo.refs.hasReflog(ref) ? repo.refs.reflog(ref) : [];
    let nth: number | null = null;
    let when = 0;
    if (/^\d+$/.test(inner) && Number(inner) < 100000000) nth = Number(inner);
    else {
      const a = approxidate(inner, repo.ctx.clock);
      if (!a.ok) return null;
      when = parseDate(inner, repo.ctx.clock)?.time ?? a.time;
    }
    const shown = name === "" ? shortRef(ref) : name;
    if (nth !== null) {
      if (nth === 0 && !log.length) return tip;
      if (!log.length) throw fatal(`log for ${ref} is empty`, "NOT_FOUND");
      const e = log[log.length - 1 - nth];
      if (e) {
        return e.new;
      }
      if (nth === log.length && !/^0+$/.test(log[0]!.old)) return log[0]!.old;
      throw fatal(`log for '${shown}' only has ${log.length} entries`, "NOT_FOUND");
    }
    if (!log.length) throw fatal(`log for ${ref} is empty`, "NOT_FOUND");
    for (let i = log.length - 1; i >= 0; i--) {
      const e: ReflogEntry = log[i]!;
      if (e.time <= when) return e.new;
    }
    const first = log[0]!;
    if (!o.quiet) repo.ctx.warning(`log for '${shown}' only goes back to ${formatDate({ time: first.time, tz: first.tz }, { type: "rfc", local: false }, repo.ctx.clock)}`);
    return /^0+$/.test(first.old) ? first.new : first.old;
  }

  private allTips(): Oid[] {
    const out: Oid[] = [];
    const add = (oid: Oid | null): void => {
      const c = oid === null ? null : this.repo.peelTo(oid, "commit");
      if (c !== null) out.push(c);
    };
    for (const r of this.repo.refs.list("refs/")) add(r.oid);
    add(this.repo.head());
    // Of commits with the same date the one added last comes first.
    return out.reverse();
  }

  /** Newest commit whose message matches; "!-" negates and "!!" stands for "!". */
  private searchMessage(pattern: BStr, tips: Oid[]): Oid | null {
    let negate = false;
    let p = pattern;
    if (p.startsWith("!")) {
      if (p[1] === "-") {
        negate = true;
        p = p.slice(2);
      } else if (p[1] === "!") p = p.slice(1);
      else return null;
    }
    let re: RegExp;
    try {
      re = posixRegExp(p, { extended: true });
    } catch {
      return null;
    }
    const seen = new Set<Oid>();
    const queue = tips.map((t) => this.repo.node(t)).sort(newestFirst);
    for (const q of queue) seen.add(q.oid);
    while (queue.length) {
      const c = queue.shift()!;
      if (re.test(this.repo.commit(c.oid).message) !== negate) return c.oid;
      for (const x of c.parents) {
        if (seen.has(x)) continue;
        seen.add(x);
        const n = this.repo.node(x);
        let i = 0;
        while (i < queue.length && queue[i]!.date >= n.date) i++;
        queue.splice(i, 0, n);
      }
    }
    return null;
  }
}

/** The colon that separates a revision from a path, ignoring any inside of `^{...}` and `@{...}`. */
export function topColon(s: BStr): number {
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "{" && (depth || s[i - 1] === "^" || s[i - 1] === "@")) depth++;
    else if (c === "}" && depth) depth--;
    else if (c === ":" && !depth) return i;
  }
  return -1;
}

/** Apply `[+]src:dst` to a ref; null when it does not cover it. */
export function mapRefspec(spec: BStr, ref: BStr): BStr | null {
  let s = spec.startsWith("+") ? spec.slice(1) : spec;
  if (s.startsWith("^")) return null;
  if (!s.includes(":")) s = `${s}:${s}`;
  const [src, dst] = [s.slice(0, s.indexOf(":")), s.slice(s.indexOf(":") + 1)];
  const star = src.indexOf("*");
  if (star < 0) return src === ref || "refs/heads/" + src === ref ? dst || null : null;
  const pre = src.slice(0, star);
  const post = src.slice(star + 1);
  if (!ref.startsWith(pre) || !ref.endsWith(post) || ref.length < pre.length + post.length) return null;
  return dst === "" ? null : dst.replace("*", () => ref.slice(pre.length, ref.length - post.length));
}

export function shortRef(ref: BStr): BStr {
  for (const p of ["refs/heads/", "refs/tags/", "refs/remotes/"]) if (ref.startsWith(p)) return ref.slice(p.length);
  return ref;
}

const cache = new WeakMap<Repository, Revisions>();
/** The shared instance for a repository. */
export function revisions(repo: Repository): Revisions {
  let r = cache.get(repo);
  if (!r) cache.set(repo, (r = new Revisions(repo)));
  return r;
}
