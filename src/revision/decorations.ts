import type { Repository } from "../repository.js";
import type { Oid } from "../objects/hash.js";
import { parseTag } from "../objects/commit.js";
import type { BStr } from "../util/bytes.js";
import { RESET, YELLOW, paint } from "../util/color.js";
import { wildmatch } from "../util/wildmatch.js";

/** The ref names shown next to commits. */

export type DecorationKind = "branch" | "remoteBranch" | "tag" | "stash" | "HEAD" | "grafted" | "other";
export interface Decoration {
  kind: DecorationKind;
  /** Full name; "replaced" and "grafted" stand for themselves. */
  name: BStr;
}

export interface DecorationFilter {
  include: readonly BStr[];
  exclude: readonly BStr[];
  /** From log.excludeDecoration: loses against `include`. */
  softExclude: readonly BStr[];
}

const DEFAULT_REFS = ["HEAD", "refs/heads/", "refs/remotes/", "refs/stash", "refs/tags/"];

/** Patterns without wildcards name one ref or everything below it. */
function normalizePattern(p: BStr): (ref: BStr) => boolean {
  const s = p === "HEAD" || p.startsWith("refs/") ? p : "refs/" + p;
  if (/[*?[]/.test(s)) return (ref) => wildmatch(s, ref);
  const dir = s.replace(/\/+$/, "") + "/";
  return (ref) => ref === s || ref.startsWith(dir);
}

function refFilter(f: DecorationFilter): (ref: BStr) => boolean {
  const inc = f.include.map(normalizePattern);
  const exc = f.exclude.map(normalizePattern);
  const soft = f.softExclude.map(normalizePattern);
  return (ref) => {
    if (exc.some((m) => m(ref))) return false;
    if (inc.length) return inc.some((m) => m(ref));
    return !soft.some((m) => m(ref));
  };
}

/** Filters as `git log` sets them up from options and configuration. */
export function decorationFilter(repo: Repository, o: { include?: readonly BStr[]; exclude?: readonly BStr[]; all?: boolean } = {}): DecorationFilter {
  const { config } = repo;
  let include = o.include ?? [];
  const exclude = o.exclude ?? [];
  const softExclude: BStr[] = [];
  for (const e of config.all("log.excludedecoration")) {
    if (e.value === null) repo.ctx.error("missing value for 'log.excludeDecoration'");
    else softExclude.push(e.value);
  }
  const all = o.all || config.get("log.initialdecorationset") === "all";
  if (!all && !include.length && !exclude.length && !softExclude.length) include = [...DEFAULT_REFS, repo.replaceBase];
  return { include, exclude, softExclude };
}

export interface DecorationColors {
  commit: BStr;
  symbol: BStr;
  of(kind: DecorationKind): BStr;
}

const DEFAULT_COLORS: Record<DecorationKind, BStr> = {
  branch: "\x1b[1;32m",
  remoteBranch: "\x1b[1;31m",
  tag: "\x1b[1;33m",
  stash: "\x1b[1;35m",
  HEAD: "\x1b[1;36m",
  grafted: "\x1b[1;34m",
  other: RESET,
};

const colorCache = new WeakMap<Repository, DecorationColors>();
export function decorationColors(repo: Repository): DecorationColors {
  let c = colorCache.get(repo);
  if (!c) {
    const { config } = repo;
    const table = new Map<DecorationKind, BStr>();
    for (const k of Object.keys(DEFAULT_COLORS) as DecorationKind[]) table.set(k, k === "other" ? RESET : config.color(`color.decorate.${k.toLowerCase()}`, DEFAULT_COLORS[k]));
    const commit = config.color("color.diff.commit", YELLOW);
    c = { commit, symbol: config.color("color.decorate.symbol", commit), of: (k) => table.get(k)! };
    colorCache.set(repo, c);
  }
  return c;
}

export interface DecorationStyle {
  prefix?: BStr;
  suffix?: BStr;
  separator?: BStr;
  pointer?: BStr;
  tag?: BStr;
}

/** Names of objects, collected from all refs once. */
export class Decorations {
  private map: Map<Oid, Decoration[]> | null = null;

  constructor(
    readonly repo: Repository,
    /** Asked for when the first name is shown. */
    private readonly filter: () => DecorationFilter,
    readonly full: boolean,
  ) {}

  private load(): Map<Oid, Decoration[]> {
    if (this.map) return this.map;
    const map = (this.map = new Map<Oid, Decoration[]>());
    const { repo } = this;
    const wanted = refFilter(this.filter());
    const add = (oid: Oid, d: Decoration): void => {
      const l = map.get(oid);
      if (l) l.unshift(d);
      else map.set(oid, [d]);
    };
    const replaceBase = repo.replaceBase;
    const useReplace = !repo.ctx.env["GIT_NO_REPLACE_OBJECTS"] && repo.config.bool("core.usereplacerefs", true);
    const each = (name: BStr, oid: Oid): void => {
      if (!wanted(name)) return;
      if (name.startsWith(replaceBase)) {
        const from = name.slice(replaceBase.length);
        if (useReplace && from.length === repo.algo.hexsz && /^[0-9a-f]+$/.test(from)) add(from, { kind: "grafted", name: "replaced" });
        return;
      }
      const kind = kindOf(name);
      let cur = oid;
      let type = repo.odb.typeOf(cur);
      if (type === null) return;
      add(cur, { kind, name });
      while (type === "tag") {
        cur = parseTag(repo.odb.read(cur, "tag").data, cur).object;
        type = repo.odb.typeOf(cur);
        if (type === null) return;
        add(cur, { kind: "tag", name });
      }
    };
    for (const r of repo.refs.list("")) if (r.oid) each(r.name, r.oid);
    const head = repo.refs.oid("HEAD");
    if (head !== null) each("HEAD", head);
    for (const oid of repo.grafts.keys()) add(oid, { kind: "grafted", name: "grafted" });
    return map;
  }

  get(oid: Oid): readonly Decoration[] {
    return this.load().get(oid) ?? [];
  }

  /** The checked-out branch among the names of a commit that HEAD also decorates. */
  private current(list: readonly Decoration[]): Decoration | null {
    if (!list.some((d) => d.kind === "HEAD")) return null;
    const ref = this.repo.headRef();
    return ref?.startsWith("refs/") ? (list.find((d) => d.kind === "branch" && d.name === ref) ?? null) : null;
  }

  private shown(d: Decoration): BStr {
    if (this.full) return d.name;
    for (const p of ["refs/heads/", "refs/tags/", "refs/remotes/"]) if (d.name.startsWith(p)) return d.name.slice(p.length);
    return d.name;
  }

  /** " (HEAD -> main, tag: v1)", or "" when the object has no names. */
  format(oid: Oid, color: boolean, o: DecorationStyle = {}): BStr {
    const list = this.get(oid);
    if (!list.length) return "";
    const colors = color ? decorationColors(this.repo) : null;
    const symbol = (s: BStr): BStr => (colors && s !== "" ? paint(colors.symbol, s) : s);
    const named = (k: DecorationKind, s: BStr): BStr => (colors && s !== "" ? paint(colors.of(k), s) : s);
    const current = this.current(list);
    let out = "";
    let lead = o.prefix ?? " (";
    for (const d of list) {
      // Shown next to HEAD instead.
      if (d === current) continue;
      out += symbol(lead);
      if (d.kind === "tag") out += named("tag", o.tag ?? "tag: ");
      out += named(d.kind, this.shown(d));
      if (current && d.kind === "HEAD") out += symbol(o.pointer ?? " -> ") + named(current.kind, this.shown(current));
      lead = o.separator ?? ", ";
    }
    return out + symbol(o.suffix ?? ")");
  }
}

function kindOf(name: BStr): DecorationKind {
  if (name.startsWith("refs/heads/")) return "branch";
  if (name.startsWith("refs/remotes/")) return "remoteBranch";
  if (name.startsWith("refs/tags/")) return "tag";
  if (name === "refs/stash") return "stash";
  return name === "HEAD" ? "HEAD" : "other";
}

const cache = new WeakMap<Repository, Decorations>();
/** Short decorations with the configured filters, as %d shows them by default. */
export function defaultDecorations(repo: Repository): Decorations {
  let d = cache.get(repo);
  if (!d) cache.set(repo, (d = new Decorations(repo, () => decorationFilter(repo), false)));
  return d;
}
