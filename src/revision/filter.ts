import type { Context } from "../context.js";
import type { ObjectType, Oid } from "../objects/hash.js";
import { isObjectType } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { bin, type BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { wildmatch } from "../util/wildmatch.js";
import { parseIgnore, type IgnorePattern } from "../worktree/ignore.js";
import { Revisions } from "./parse.js";

/** `--filter` specifications of partial clones: which objects a listing leaves out. */
export type FilterSpec =
  | { kind: "blob:none" }
  | { kind: "blob:limit"; limit: number }
  | { kind: "tree"; depth: number }
  | { kind: "sparse"; oid: BStr }
  | { kind: "type"; type: ObjectType }
  | { kind: "auto" }
  | { kind: "combine"; parts: FilterSpec[] };

export interface FilterParseOptions {
  /** "auto" is meaningful to the caller. */
  auto?: boolean;
}

function parseSize(v: BStr): number | null {
  const m = /^\s*\+?(0[xX][0-9a-fA-F]+|\d+)([kKmMgG]?)$/.exec(v);
  if (!m) return null;
  const n = /^0[0-7]+$/.test(m[1]!) ? parseInt(m[1]!, 8) : Number(m[1]);
  return n * { "": 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3 }[m[2]!.toLowerCase()]!;
}

const RESERVED = /[\x00-\x20~`!@#$^&*()[\]{}\\;'",<>?]/;

export function parseFilter(text: BStr, o: FilterParseOptions = {}): FilterSpec {
  const bad = (): Error => fatal(`invalid filter-spec '${text}'`);
  if (text === "blob:none") return { kind: "blob:none" };
  if (text.startsWith("blob:limit=")) {
    const limit = parseSize(text.slice(11));
    if (limit === null) throw bad();
    return { kind: "blob:limit", limit };
  }
  if (text.startsWith("tree:")) {
    const depth = parseSize(text.slice(5));
    if (depth === null || depth > Number.MAX_SAFE_INTEGER) throw fatal("expected 'tree:<depth>'");
    return { kind: "tree", depth };
  }
  if (text.startsWith("sparse:oid=")) return { kind: "sparse", oid: text.slice(11) };
  if (text.startsWith("sparse:path=")) throw fatal("sparse:path filters support has been dropped");
  if (text.startsWith("object:type=")) {
    const type = text.slice(12);
    if (!isObjectType(type)) throw fatal(`'${type}' for 'object:type=<type>' is not a valid object type`);
    return { kind: "type", type };
  }
  if (text === "auto") {
    if (!o.auto) throw fatal("'auto' filter not supported by this command");
    return { kind: "auto" };
  }
  if (text.startsWith("combine:")) {
    const body = text.slice(8);
    if (body === "") throw fatal("expected something after combine:");
    const parts: FilterSpec[] = [];
    for (const raw of body.split("+")) {
      if (raw === "" && parts.length) continue;
      const odd = RESERVED.exec(raw);
      if (odd) throw fatal(`must escape char in sub-filter-spec: '${odd[0]}'`);
      parts.push(parseFilter(raw.replace(/%([0-9a-fA-F]{2})/g, (_m, h: string) => String.fromCharCode(parseInt(h, 16))), o));
    }
    return parts.length === 1 ? parts[0]! : { kind: "combine", parts };
  }
  throw bad();
}

/** Join repeated `--filter` options. */
export function combineFilters(ctx: Context, a: FilterSpec | null, b: FilterSpec): FilterSpec {
  if (!a) return b;
  if (a.kind === "auto" || b.kind === "auto") throw fatal("an 'auto' filter is incompatible with any other filter", "INVALID_ARGUMENT");
  for (const p of a.kind === "combine" ? [b] : [a, b]) ctx.trace.log("", `Add to combine filter-spec: ${encodePart(filterText(p))}`);
  return { kind: "combine", parts: [...(a.kind === "combine" ? a.parts : [a]), b] };
}

const encodePart = (s: BStr): BStr => s.replace(/[\x00-\x20~`!@#$^&*()[\]{}\\;'",<>?%+]/g, (c) => "%" + c.charCodeAt(0).toString(16).padStart(2, "0"));

/** The specification as text again; sizes are written out, as the protocol wants them. */
export function filterText(f: FilterSpec): BStr {
  switch (f.kind) {
    case "blob:none":
    case "auto": return f.kind;
    case "blob:limit": return `blob:limit=${f.limit}`;
    case "tree": return `tree:${f.depth}`;
    case "sparse": return `sparse:oid=${f.oid}`;
    case "type": return `object:type=${f.type}`;
    case "combine": return "combine:" + f.parts.map((p) => encodePart(filterText(p))).join("+");
  }
}

/** The object belongs in the listing. */
export const SHOW = 1;
/** No later sighting can change the verdict. */
export const SETTLED = 2;
/** The contents of the tree need no look. */
export const SKIP = 4;

export interface Filter {
  /** Whether to note every object left out, which costs extra tree reading. */
  collect: boolean;
  readonly omitted: Set<Oid>;
  plain(type: "commit" | "tag", oid: Oid): number;
  enter(oid: Oid, path: BStr): number;
  leave(): void;
  blob(oid: Oid, path: BStr): number;
}

class BlobFilter implements Filter {
  collect = false;
  readonly omitted = new Set<Oid>();
  constructor(
    private readonly repo: Repository,
    private readonly limit: number | null,
  ) {}
  plain(): number {
    return SHOW | SETTLED;
  }
  enter(): number {
    return SHOW | SETTLED;
  }
  leave(): void {}
  blob(oid: Oid): number {
    if (this.limit !== null) {
      const i = this.repo.odb.tryInfo(oid);
      // A missing blob is shown, so that whoever reads the list can complain.
      if (!i || i.size < this.limit) return SHOW | SETTLED;
    }
    if (this.collect) this.omitted.add(oid);
    return SETTLED;
  }
}

class DepthFilter implements Filter {
  collect = false;
  readonly omitted = new Set<Oid>();
  private depth = 0;
  /** Shallowest depth each tree was seen at. */
  private readonly seen = new Map<Oid, number>();
  constructor(private readonly limit: number) {}
  plain(): number {
    return SHOW | SETTLED;
  }
  enter(oid: Oid): number {
    const at = this.depth++;
    const had = this.seen.get(oid);
    if (had !== undefined && had <= at) return SKIP | (had < this.limit ? SHOW : 0);
    this.seen.set(oid, at);
    if (at < this.limit) {
      this.omitted.delete(oid);
      return SHOW;
    }
    if (!this.collect) return SKIP;
    // Reached deeper before means its contents are noted already.
    if (had !== undefined || this.omitted.has(oid)) return SKIP;
    this.omitted.add(oid);
    return 0;
  }
  leave(): void {
    this.depth--;
  }
  blob(oid: Oid): number {
    if (this.depth < this.limit) {
      this.omitted.delete(oid);
      return SHOW | SETTLED;
    }
    if (this.collect) this.omitted.add(oid);
    return 0;
  }
}

class TypeFilter implements Filter {
  collect = false;
  readonly omitted = new Set<Oid>();
  constructor(private readonly type: ObjectType) {}
  plain(type: "commit" | "tag"): number {
    return type === this.type ? SHOW | SETTLED : SETTLED;
  }
  enter(): number {
    if (this.type === "tree") return SHOW | SETTLED;
    if (this.type === "commit" || this.type === "tag") return SETTLED | SKIP;
    return SETTLED;
  }
  leave(): void {}
  blob(): number {
    return this.type === "blob" ? SHOW | SETTLED : SETTLED;
  }
}

/** Last matching pattern of a sparse-checkout list, or null when none says anything. */
export function sparseMatch(patterns: readonly IgnorePattern[], path: BStr, isDir: boolean): boolean | null {
  const base = path.slice(path.lastIndexOf("/") + 1);
  for (let i = patterns.length - 1; i >= 0; i--) {
    const p = patterns[i]!;
    if (p.dirOnly && !isDir) continue;
    const text = p.base ? base : path;
    if (p.glob ? wildmatch(p.pattern, text, { pathname: !p.base }) : p.pattern === text) return !p.negative;
  }
  return null;
}

class SparseFilter implements Filter {
  collect = false;
  readonly omitted = new Set<Oid>();
  private readonly frames: { match: boolean; path: BStr }[] = [];
  private readonly visited = new Set<string>();
  constructor(private readonly patterns: readonly IgnorePattern[]) {}
  plain(): number {
    return SHOW | SETTLED;
  }
  private get inherited(): boolean {
    return this.frames.length ? this.frames[this.frames.length - 1]!.match : false;
  }
  enter(oid: Oid, path: BStr): number {
    const match = path === "" ? this.inherited : (sparseMatch(this.patterns, path, true) ?? this.inherited);
    this.frames.push({ match, path });
    // The same tree elsewhere may match differently; at the same place it cannot.
    const key = `${oid}:${match ? 1 : 0}${path}`;
    if (this.visited.has(key)) return SHOW | SKIP;
    this.visited.add(key);
    return SHOW;
  }
  leave(): void {
    this.frames.pop();
  }
  blob(oid: Oid, path: BStr): number {
    if (sparseMatch(this.patterns, path, false) ?? this.inherited) {
      this.omitted.delete(oid);
      return SHOW | SETTLED;
    }
    if (this.collect) this.omitted.add(oid);
    return 0;
  }
}

/** Shows what every part shows at the same sighting. */
class CombinedFilter implements Filter {
  private on = false;
  private depth = 0;
  private readonly parts: { filter: Filter; settled: Set<Oid>; skipFrom: number }[];
  constructor(filters: Filter[]) {
    this.parts = filters.map((filter) => ({ filter, settled: new Set(), skipFrom: -1 }));
  }
  get collect(): boolean {
    return this.on;
  }
  set collect(v: boolean) {
    this.on = v;
    for (const p of this.parts) p.filter.collect = v;
  }
  get omitted(): Set<Oid> {
    const all = new Set<Oid>();
    for (const p of this.parts) for (const o of p.filter.omitted) all.add(o);
    return all;
  }
  private ask(oid: Oid, f: (x: Filter) => number): number {
    let all = SHOW | SETTLED;
    for (const p of this.parts) {
      let v = 0;
      if (p.settled.has(oid)) v = SETTLED;
      else if (p.skipFrom < 0) {
        v = f(p.filter);
        if (v & SETTLED) p.settled.add(oid);
      }
      all &= v;
      if (!(v & SETTLED)) all &= ~SETTLED;
    }
    return all;
  }
  plain(type: "commit" | "tag", oid: Oid): number {
    return this.ask(oid, (x) => x.plain(type, oid));
  }
  enter(oid: Oid, path: BStr): number {
    this.depth++;
    let show = SHOW;
    let settled = SETTLED;
    let skip = SKIP;
    for (const p of this.parts) {
      if (p.skipFrom >= 0) {
        show = 0;
        if (!p.settled.has(oid)) settled = 0;
        continue;
      }
      let v = p.filter.enter(oid, path);
      if (p.settled.has(oid)) v = (v & SKIP) | SETTLED;
      else if (v & SETTLED) p.settled.add(oid);
      show &= v;
      settled &= v;
      if (v & SKIP) p.skipFrom = this.depth;
      else skip = 0;
    }
    return show | settled | skip;
  }
  leave(): void {
    for (const p of this.parts) {
      if (p.skipFrom >= 0 && p.skipFrom < this.depth) continue;
      p.skipFrom = -1;
      p.filter.leave();
    }
    this.depth--;
  }
  blob(oid: Oid, path: BStr): number {
    return this.ask(oid, (x) => x.blob(oid, path));
  }
}

export function makeFilter(repo: Repository, spec: FilterSpec): Filter {
  switch (spec.kind) {
    case "blob:none": return new BlobFilter(repo, null);
    case "blob:limit": return new BlobFilter(repo, spec.limit);
    case "tree": return new DepthFilter(spec.depth);
    case "type": return new TypeFilter(spec.type);
    case "sparse": {
      const found = new Revisions(repo).find(spec.oid, { want: "blob", quiet: true });
      if (!found) throw fatal(`unable to access sparse blob in '${spec.oid}'`);
      const o = repo.odb.tryRead(found.oid);
      if (!o || o.type !== "blob") throw fatal(`unable to parse sparse filter data in ${found.oid}`);
      return new SparseFilter(parseIgnore(bin(o.data), "", ""));
    }
    case "combine": return new CombinedFilter(spec.parts.map((p) => makeFilter(repo, p)));
    case "auto": throw fatal("'auto' filter not supported by this command");
  }
}
