import type { Context } from "../context.js";
import { formatTrailers, TrailerConfig, type TrailerFormat } from "../commit/trailers.js";
import { checkCommitSignature, type SignatureCheck } from "../commit/signature.js";
import { parseBool } from "../config/config.js";
import { splitIdent } from "../ident.js";
import { Mailmap } from "../mailmap.js";
import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { Describer, type DescribeOptions } from "../revision/describe.js";
import { aheadBehind, distancesTo, topoLevels, type Distance } from "../revision/graph.js";
import { revisions } from "../revision/parse.js";
import { sanitizeSubject } from "../revision/pretty.js";
import { listWorktrees } from "../worktree/linked.js";
import { toText, trimBytes, type BStr } from "../util/bytes.js";
import { parseColor } from "../util/color.js";
import { badDateFormat, DATE_NORMAL, formatDate, parseDateMode, parseTz, type GitDate } from "../util/date.js";
import { fatal } from "../util/errors.js";
import { commitBehind, type ObjectView, type RefItem } from "./item.js";
import { RefShortener } from "./shorten.js";

export type Position = "left" | "middle" | "right";

/** Atoms that give structure to a format rather than a value. */
export type Control =
  | { t: "if"; equals: BStr | null; negate: boolean }
  | { t: "then" }
  | { t: "else" }
  | { t: "end" }
  | { t: "align"; width: number; position: Position };

export interface Atom {
  readonly name: BStr;
  text: (x: RefItem) => BStr;
  /** Value to sort by when it is a number. */
  num?: (x: RefItem) => number;
  control?: Control;
  /** Set for %(color:...): whether it is anything but a reset. */
  paints?: boolean;
  /** Raw bytes, which some languages cannot quote. */
  binary?: boolean;
  /** Look at the whole list, before sorting and filling in. */
  prepare?: (items: readonly RefItem[]) => void;
}

const integer = (s: BStr): number | null => (/^[ \t\n\r\v\f]*[+-]?\d+$/.test(s) ? Number(s) : null);
const unrecognized = (name: BStr, arg: BStr): Error => fatal(`unrecognized %(${name}) argument: ${arg}`);

/** Everything the atoms of one command share: looked up once, used for every ref. */
export class AtomScope {
  private readonly cache = new Map<BStr, Atom>();
  /** Use colors for %(color:...). */
  color = false;

  constructor(readonly repo: Repository) {}
  get ctx(): Context {
    return this.repo.ctx;
  }

  private memo = new Map<string, unknown>();
  private once<T>(key: string, make: () => T): T {
    if (!this.memo.has(key)) this.memo.set(key, make());
    return this.memo.get(key) as T;
  }
  get shortener(): RefShortener {
    return this.once("short", () => new RefShortener(this.repo.refs, this.repo.config.bool("core.warnambiguousrefs", true)!));
  }
  get headRef(): BStr | null {
    return this.once("head", () => this.repo.headRef());
  }
  get mailmap(): Mailmap {
    return this.once("mailmap", () => Mailmap.load(this.repo));
  }
  get trailers(): TrailerConfig {
    return this.once("trailers", () => new TrailerConfig(this.repo.config, this.ctx));
  }
  get levels(): ReturnType<typeof topoLevels> {
    return this.once("levels", () => topoLevels(this.repo));
  }
  get worktrees(): Map<BStr, BStr> {
    return this.once("worktrees", () => {
      const m = new Map<BStr, BStr>();
      for (const w of listWorktrees(this.repo)) if (w.branch !== null && !m.has(w.branch)) m.set(w.branch, w.path);
      return m;
    });
  }

  atom(name: BStr): Atom {
    let a = this.cache.get(name);
    if (!a) this.cache.set(name, (a = this.compile(name)));
    return a;
  }

  /** Tell the atoms which refs there are. */
  prepare(items: readonly RefItem[]): void {
    for (const a of this.cache.values()) a.prepare?.(items);
  }

  private compile(spec: BStr): Atom {
    const deref = spec.startsWith("*");
    const full = deref ? spec.slice(1) : spec;
    if (full === "") throw fatal(`malformed field name: ${spec}`);
    const colon = full.indexOf(":");
    const name = colon < 0 ? full : full.slice(0, colon);
    const empty = colon >= 0 && colon === full.length - 1;
    const arg = colon < 0 || empty ? null : full.slice(colon + 1);
    const make = ATOMS[name];
    if (!make || !Object.hasOwn(ATOMS, name)) throw fatal(`unknown field name: ${spec}`);
    const view = deref ? (x: RefItem): ObjectView | null => x.peeled : (x: RefItem): ObjectView | null => x.object;
    return { name: spec, ...make({ scope: this, repo: this.repo, name, shown: deref ? "*" + name : name, spec, arg, empty, deref, view }) };
  }
}

/** Whether a format field has this name. */
export const isField = (name: BStr): boolean => Object.hasOwn(ATOMS, name.replace(/^\*/, "").replace(/:[^]*$/, ""));

interface Request {
  scope: AtomScope;
  repo: Repository;
  name: BStr;
  /** Name as written, with the "*". */
  shown: BStr;
  spec: BStr;
  arg: BStr | null;
  /** There is a colon with nothing after it. */
  empty: boolean;
  deref: boolean;
  view: (x: RefItem) => ObjectView | null;
}
type Made = Omit<Atom, "name">;

const none = (q: Request): void => {
  if (q.arg !== null) throw fatal(`%(${q.name}) does not take arguments`);
};
/** Text of an object, "" when there is nothing to look at. */
const ofObject = (q: Request, f: (o: ObjectView, x: RefItem) => BStr): Made => ({
  text: (x) => {
    const o = q.view(x);
    return o ? f(o, x) : "";
  },
});
const count = (q: Request, f: (o: ObjectView) => number | null): Made => ({
  text: (x) => {
    const o = q.view(x);
    const n = o ? f(o) : null;
    return n === null ? "" : String(n);
  },
  num: (x) => {
    const o = q.view(x);
    return (o ? f(o) : null) ?? 0;
  },
});
const hasMessage = (o: ObjectView): boolean => o.type === "commit" || o.type === "tag";

// ---- names

type NameStyle = (scope: AtomScope, name: BStr) => BStr;

function stripParts(name: BStr, n: number, fromStart: boolean): BStr {
  const parts = name.split("/");
  const drop = n >= 0 ? n : Math.max(0, parts.length + n);
  if (drop >= parts.length) return n >= 0 ? "" : name;
  return (fromStart ? parts.slice(drop) : parts.slice(0, parts.length - drop)).join("/");
}

/** `:short`, `:lstrip=N` and the like; null when the argument is something else. */
function nameStyle(arg: BStr | null): NameStyle | null {
  if (arg === null) return (_, n) => n;
  if (arg === "short") return (s, n) => s.shortener.shorten(n);
  const m = /^(lstrip|strip|rstrip)=([^]*)$/.exec(arg);
  if (!m) return null;
  const n = integer(m[2]!);
  if (n === null) throw fatal(`Integer value expected refname:${m[1] === "rstrip" ? "rstrip" : "lstrip"}=${m[2]!}`);
  return (_, name) => stripParts(name, n, m[1] !== "rstrip");
}
const styleOrFail = (q: Request): NameStyle => {
  const s = nameStyle(q.arg);
  if (!s) throw unrecognized(q.name, q.arg!);
  return s;
};

function objectName(q: Request, pick: (o: ObjectView) => readonly Oid[]): Made {
  let digits: number | null | undefined;
  if (q.arg === "short") digits = null;
  else if (q.arg?.startsWith("short=")) {
    const v = q.arg.slice(6);
    const n = integer(v);
    if (n === null || n <= 0) throw fatal(`positive value expected '${v}' in %(${q.spec})`);
    digits = Math.max(n, 4);
  } else if (q.arg !== null) throw unrecognized(q.name, q.arg);
  const revs = revisions(q.repo);
  return ofObject(q, (o) => {
    const ids = pick(o);
    return digits === undefined ? ids.join(" ") : ids.map((i) => revs.abbrev(i, digits)).join(" ");
  });
}

// ---- people and dates

function who(role: "author" | "committer" | "tagger" | "creator"): (o: ObjectView) => BStr | null {
  return (o) => {
    if (o.type === "commit") return role === "tagger" ? null : o.header(role === "creator" ? "committer" : role);
    if (o.type === "tag") return role === "tagger" || role === "creator" ? o.header("tagger") : null;
    return null;
  };
}
type Person = ReturnType<typeof who>;

const wholeIdent = (role: "author" | "committer" | "tagger") => (q: Request): Made => ofObject(q, (o) => (q.arg === null ? (who(role)(o) ?? "") : ""));

function personName(line: BStr): BStr {
  const lt = line.indexOf(" <");
  return lt < 0 ? "" : line.slice(0, lt);
}
function personEmail(line: BStr): BStr {
  const lt = line.indexOf("<");
  const gt = lt < 0 ? -1 : line.indexOf(">", lt);
  return gt < 0 ? "" : line.slice(lt, gt + 1);
}
function personLocalPart(line: BStr): BStr {
  const lt = line.indexOf("<");
  const at = lt < 0 ? -1 : line.indexOf("@", lt);
  const end = at < 0 ? line.indexOf(">", lt) : at;
  return lt < 0 || end < 0 ? "" : line.slice(lt + 1, end);
}
/** Date after the address. Whatever follows it counts for something: garbage is the start of 1970. */
function personDate(line: BStr): GitDate | null {
  const gt = line.indexOf("> ");
  if (gt < 0) return null;
  const m = /^[ \t\n\r]*([+-]?\d+)?[ \t\n\r]*([+-]?\d+)?/.exec(line.slice(gt + 2))!;
  if (m[1] === undefined) return { time: 0, tz: 0 };
  const n = BigInt(m[1]);
  if (n >= 1n << 64n || n <= -(1n << 64n)) return null;
  if (n < 0n) throw fatal(`Timestamp too large for this system: ${BigInt.asUintN(64, n)}`);
  return { time: Number(n), tz: parseTz(m[2] ?? "0") };
}
function mapped(scope: AtomScope, line: BStr): BStr {
  const id = splitIdent(line);
  if (!id) return line;
  const to = scope.mailmap.map(id.name, id.email);
  if (to.name === id.name && to.email === id.email) return line;
  return `${to.name} <${to.email}>${line.slice(line.indexOf(">", line.indexOf("<")) + 1)}`;
}

const nameAtom = (get: Person) => (q: Request): Made => {
  if (q.arg !== null && q.arg !== "mailmap") throw unrecognized(q.name, q.arg);
  return ofObject(q, (o) => {
    const line = get(o);
    return line === null ? "" : personName(q.arg ? mapped(q.scope, line) : line);
  });
};
const emailAtom = (get: Person) => (q: Request): Made => {
  let trim = false;
  let local = false;
  let map = false;
  for (let rest = q.arg; rest !== null; ) {
    const m = /^(trim|localpart|mailmap)/.exec(rest);
    if (!m) throw unrecognized(q.name, rest);
    if (m[1] === "trim") trim = true;
    else if (m[1] === "localpart") local = true;
    else map = true;
    const tail: BStr = rest.slice(m[1]!.length);
    if (tail === "") break;
    if (tail[0] !== ",") throw unrecognized(q.name, tail);
    rest = tail.slice(1);
  }
  return ofObject(q, (o) => {
    const line = get(o);
    if (line === null) return "";
    const who = map ? mapped(q.scope, line) : line;
    if (local) return personLocalPart(who);
    const email = personEmail(who);
    return trim ? email.slice(1, -1) : email;
  });
};
const dateAtom = (get: Person) => (q: Request): Made => {
  const { clock, stdout } = q.scope.ctx;
  if (q.empty) throw fatal("unknown date format ");
  const mode = q.arg === null ? DATE_NORMAL : parseDateMode(q.arg, stdout.isTTY);
  if (!mode) throw badDateFormat(q.arg!);
  const date = (x: RefItem): GitDate | null => {
    const o = q.view(x);
    const line = o ? get(o) : null;
    return line === null ? null : personDate(line);
  };
  const made: Made = {
    text: (x) => {
      const d = date(x);
      return d ? formatDate(d, mode, clock) : "";
    },
  };
  if (q.arg === null) made.num = (x) => date(x)?.time ?? 0;
  return made;
};

// ---- messages

function subjectLine(parts: BStr): BStr {
  return parts.replace(/\r\n/g, "\n").replace(/\n/g, " ").replace(/\r$/, "");
}

function trailerFormat(arg: BStr | null): TrailerFormat {
  const f: { -readonly [K in keyof TrailerFormat]: TrailerFormat[K] } = {};
  if (arg === null) return f;
  const keys: BStr[] = [];
  const list = arg.split(",");
  if (list[list.length - 1] === "") list.pop();
  for (const item of list) {
    const eq = item.indexOf("=");
    const key = eq < 0 ? item : item.slice(0, eq);
    const value = eq < 0 ? null : item.slice(eq + 1);
    const bool = (): boolean => {
      const b = value === null ? true : parseBool(value);
      if (b === null) throw fatal("unknown %(trailers) argument: ");
      return b;
    };
    switch (key) {
      case "key":
        if (value === null) throw fatal("expected %(trailers:key=<value>)");
        keys.push(value.replace(/:$/, ""));
        f.onlyTrailers = true;
        break;
      case "only": f.onlyTrailers = bool(); break;
      case "unfold": f.unfold = bool(); break;
      case "keyonly": f.keyOnly = bool(); break;
      case "valueonly": f.valueOnly = bool(); break;
      case "separator": f.separator = expandCodes(value ?? ""); break;
      case "key_value_separator": f.keyValueSeparator = expandCodes(value ?? ""); break;
      default: throw fatal(`unknown %(trailers) argument: ${item}`);
    }
  }
  if (keys.length) f.keys = keys;
  return f;
}
const expandCodes = (s: BStr): BStr => s.replace(/%(n|%|x[0-9A-Fa-f]{2})/g, (_, c: string) => (c === "n" ? "\n" : c === "%" ? "%" : String.fromCharCode(parseInt(c.slice(1), 16))));

const trailersAtom = (q: Request): Made => {
  const f = trailerFormat(q.arg);
  return ofObject(q, (o) => (hasMessage(o) ? formatTrailers(o.message.subject + "\n\n" + o.message.body, q.scope.trailers, f) : ""));
};

function contents(q: Request): Made {
  const part = (f: (o: ObjectView) => BStr): Made => ofObject(q, (o) => (hasMessage(o) ? f(o) : ""));
  const { arg } = q;
  switch (arg) {
    case null: return part((o) => o.message.whole);
    case "subject": return part((o) => subjectLine(o.message.subject));
    case "body": return part((o) => o.message.body);
    case "signature": return part((o) => o.message.signature);
    case "size": return count(q, (o) => (hasMessage(o) ? o.message.whole.length : null));
    case "trailers": return trailersAtom({ ...q, arg: null });
  }
  if (arg.startsWith("trailers:")) return trailersAtom({ ...q, arg: arg.slice(9) || null });
  if (arg.startsWith("lines=")) {
    const n = /^\d+$/.test(arg.slice(6)) ? Number(arg.slice(6)) : null;
    if (n === null) throw fatal(`positive value expected contents:${arg}`);
    return part((o) => {
      const { whole, signature } = o.message;
      const text = whole.slice(0, whole.length - signature.length);
      const lines = text.split("\n");
      if (text.endsWith("\n") || text === "") lines.pop();
      return lines.slice(0, n).join("\n    ");
    });
  }
  throw unrecognized(q.name, arg);
}

// ---- tracking

function tracking(q: Request): Made {
  const isPush = q.name === "push";
  const revs = revisions(q.repo);
  const { config, refs } = q.repo;
  const target = (branch: BStr): BStr | null => (isPush ? revs.tryPush(branch) : revs.tryUpstream(branch));
  const forBranch = (f: (branch: BStr) => BStr): Made => ({ text: (x) => (x.kind === "branch" ? f(x.name.slice(11)) : "") });
  const words = q.arg?.split(",") ?? [];
  const noBracket = words.includes("nobracket");
  const kinds = words.filter((w) => w !== "nobracket");
  const last = kinds[kinds.length - 1];
  if (words.length > 1 && !kinds.every((w) => ["track", "trackshort", "remotename", "remoteref"].includes(w))) throw unrecognized(q.name, q.arg!);
  if (last === "remotename") {
    return forBranch((b) => (isPush ? (revs.pushRemote(b) ?? "") : target(b) === null ? "" : config.get(`branch.${b}.remote`)!));
  }
  if (last === "remoteref") {
    return forBranch((b) => (isPush ? (revs.pushRefspec(b).to ?? "") : target(b) === null ? "" : config.get(`branch.${b}.merge`)!));
  }
  if (last === "track" || last === "trackshort" || noBracket) {
    return {
      text: (x) => {
        if (x.kind !== "branch") return "";
        const t = target(x.name.slice(11));
        if (t === null) return "";
        const to = refs.oid(t);
        if (to === null) return last === "trackshort" ? "" : noBracket ? "gone" : "[gone]";
        const { ahead, behind } = aheadBehind(q.repo, x.oid, to);
        if (last === "trackshort") return ahead && behind ? "<>" : ahead ? ">" : behind ? "<" : "=";
        const text = [ahead ? `ahead ${ahead}` : "", behind ? `behind ${behind}` : ""].filter(Boolean).join(", ");
        return text === "" || noBracket ? text : `[${text}]`;
      },
    };
  }
  const style = styleOrFail(q);
  return forBranch((b) => {
    const t = target(b);
    return t === null ? "" : style(q.scope, t);
  });
}

// ---- whole-list atoms

function baseCommit(q: Request): Oid {
  if (q.arg === null) throw fatal(`expected format: %(${q.name}:<committish>)`);
  const found = revisions(q.repo).find(q.arg);
  const oid = found && commitBehind(q.repo, found.oid);
  if (oid === null) throw fatal(`failed to find '${q.arg}'`);
  return oid;
}

/** The ref whose first-parent history meets that of `base` closest to `base`: a ref to `base` itself, else the first one. */
function closestBase(repo: Repository, base: Oid, items: readonly RefItem[]): RefItem | null {
  const depth = new Map<Oid, number>();
  for (let at: Oid | undefined = base, i = 0; at; at = repo.tryNode(at)?.parents[0]) depth.set(at, i++);
  let best: RefItem | null = null;
  let least = Infinity;
  const seen = new Set<Oid>();
  // All are read first, because those that are broken are to be told.
  const tips = items.map((x) => x.findCommit() ?? undefined);
  const exact = tips.indexOf(base);
  if (exact >= 0) return items[exact]!;
  for (const [i, x] of items.entries()) {
    let at = tips[i];
    // A chain walked before cannot lead to anything better.
    while (at && !seen.has(at)) {
      const d = depth.get(at);
      if (d !== undefined) {
        if (d < least) {
          least = d;
          best = x;
        }
        break;
      }
      seen.add(at);
      at = repo.tryNode(at)?.parents[0];
    }
  }
  return best;
}

function describeOptions(arg: BStr | null): DescribeOptions {
  const o: DescribeOptions = {};
  const match: BStr[] = [];
  const exclude: BStr[] = [];
  for (let rest = arg; rest; ) {
    const m = /^(tags|abbrev|match|exclude)(?:=([^,]*))?(?:,|$)/.exec(rest);
    if (!m) throw unrecognized("describe", rest);
    const value = m[2] ?? null;
    switch (m[1]) {
      case "tags": {
        const b = value === null ? true : parseBool(value);
        if (b === null) throw unrecognized("describe", rest);
        o.tags = b;
        break;
      }
      case "abbrev": {
        if (!value) throw fatal("argument expected for describe:abbrev");
        const n = integer(value);
        if (n === null) throw fatal(`cannot fully parse describe:abbrev=${value}`);
        if (n < 0) throw fatal(`positive value expected describe:abbrev=${value}`);
        o.abbrev = n;
        break;
      }
      default:
        if (!value) throw fatal(`value expected describe:${m[1]}=`);
        (m[1] === "match" ? match : exclude).push(value);
    }
    rest = rest.slice(m[0].length);
  }
  return { ...o, match, exclude };
}

function alignment(q: Request): Control {
  if (q.arg === null) throw fatal("expected format: %(align:<width>,<position>)");
  let width: number | null = null;
  let position: Position = "left";
  const isPosition = (s: BStr): s is Position => s === "left" || s === "middle" || s === "right";
  const asWidth = (s: BStr): number | null => (/^\+?\d+$/.test(s) ? Number(s) : null);
  for (const word of q.arg.split(",")) {
    if (word.startsWith("position=")) {
      const p = word.slice(9);
      if (!isPosition(p)) throw fatal(`unrecognized position:${p}`);
      position = p;
    } else if (word.startsWith("width=")) {
      width = asWidth(word.slice(6));
      if (width === null) throw fatal(`unrecognized width:${word.slice(6)}`);
    } else if (isPosition(word)) position = word;
    else if (asWidth(word) !== null) width = asWidth(word);
    else throw unrecognized("align", word);
  }
  if (width === null) throw fatal("positive width expected with the %(align) atom");
  return { t: "align", width, position };
}
const structure = (control: Control): Made => ({ text: () => "", control });

const SIGNATURE_PARTS: Record<string, (c: SignatureCheck) => BStr> = {
  grade: (c) => c.result,
  signer: (c) => c.signer,
  key: (c) => c.key,
  fingerprint: (c) => c.fingerprint,
  primarykeyfingerprint: (c) => c.primaryKey,
  trustlevel: (c) => c.trust,
};

const ATOMS: Record<string, (q: Request) => Made> = {
  refname: (q) => {
    const style = styleOrFail(q);
    return { text: (x) => (x.kind === "detached" ? x.name : style(q.scope, x.name)) + (q.deref ? "^{}" : "") };
  },
  objecttype: (q) => (none(q), ofObject(q, (o) => o.type)),
  objectsize: (q) => {
    if (q.arg !== null && q.arg !== "disk") throw unrecognized(q.name, q.arg);
    return count(q, (o) => (q.arg ? o.info.diskSize : o.info.size));
  },
  objectname: (q) => objectName(q, (o) => [o.oid]),
  deltabase: (q) => (none(q), ofObject(q, (o) => o.info.deltaBase ?? q.repo.algo.nullOid)),
  tree: (q) => objectName(q, (o) => (o.type === "commit" ? [o.header("tree") ?? ""] : [])),
  parent: (q) => objectName(q, (o) => (o.type === "commit" ? o.parents : [])),
  numparent: (q) => count(q, (o) => (o.type === "commit" ? o.parents.length : null)),
  object: (q) => ofObject(q, (o) => (o.type === "tag" ? (o.header("object") ?? "") : "")),
  type: (q) => ofObject(q, (o) => (o.type === "tag" ? (o.header("type") ?? "") : "")),
  tag: (q) => ofObject(q, (o) => (o.type === "tag" ? (o.header("tag") ?? "") : "")),
  author: wholeIdent("author"),
  authorname: nameAtom(who("author")),
  authoremail: emailAtom(who("author")),
  authordate: dateAtom(who("author")),
  committer: wholeIdent("committer"),
  committername: nameAtom(who("committer")),
  committeremail: emailAtom(who("committer")),
  committerdate: dateAtom(who("committer")),
  tagger: wholeIdent("tagger"),
  taggername: nameAtom(who("tagger")),
  taggeremail: emailAtom(who("tagger")),
  taggerdate: dateAtom(who("tagger")),
  creator: (q) => ofObject(q, (o) => who("creator")(o) ?? ""),
  creatordate: dateAtom(who("creator")),
  subject: (q) => {
    if (q.arg !== null && q.arg !== "sanitize") throw unrecognized(q.name, q.arg);
    return ofObject(q, (o) => {
      if (!hasMessage(o)) return "";
      const s = subjectLine(o.message.subject);
      return q.arg ? sanitizeSubject(s) : s;
    });
  },
  body: (q) => (none(q), ofObject(q, (o) => (hasMessage(o) ? o.message.signedBody : ""))),
  trailers: trailersAtom,
  contents,
  raw: (q) => {
    if (q.arg === "size") return count(q, (o) => o.raw.length);
    if (q.arg !== null) throw unrecognized(q.name, q.arg);
    return { ...ofObject(q, (o) => o.raw), binary: true };
  },
  upstream: tracking,
  push: tracking,
  symref: (q) => {
    const style = styleOrFail(q);
    return { text: (x) => (x.symref === null ? "" : style(q.scope, x.symref)) + (q.deref ? "^{}" : "") };
  },
  flag: () => ({ text: (x) => (x.symref === null ? "" : "symref") }),
  HEAD: (q) => (none(q), { text: (x) => (x.kind === "detached" || x.name === q.scope.headRef ? "*" : " ") }),
  color: (q) => {
    if (q.arg === null) throw fatal("expected format: %(color:<color>)");
    const c = parseColor(toText(q.arg));
    if (c === null) {
      q.scope.ctx.error(`invalid color value: ${q.arg}`);
      throw fatal(`unrecognized color: %(${q.shown}:${q.arg})`);
    }
    return { text: () => (q.scope.color ? c : ""), paints: trimBytes(q.arg) !== "reset" };
  },
  worktreepath: (q) => ({ text: (x) => (x.kind === "branch" ? (q.scope.worktrees.get(x.name) ?? "") : "") }),
  "ahead-behind": (q) => {
    const base = baseCommit(q);
    let distances: Map<Oid, Distance> | null = null;
    return {
      prepare: (items) => {
        const tips = items.map((x) => x.findCommit({ explain: true })).filter((c) => c !== null);
        distances = distancesTo(q.repo, q.scope.levels, base, tips);
      },
      text: (x) => {
        const d = distances?.get(x.findCommit() ?? "");
        return d ? `${d.ahead} ${d.behind}` : "";
      },
    };
  },
  "is-base": (q) => {
    const base = baseCommit(q);
    let best: RefItem | null = null;
    return {
      prepare: (items) => (best = closestBase(q.repo, base, items)),
      text: (x) => (x === best ? `(${q.arg})` : ""),
    };
  },
  describe: (q) => {
    const o = describeOptions(q.arg);
    let d: Describer | null = null;
    return ofObject(q, (v, x) => {
      const target = q.deref ? v : (x.peeled ?? v);
      return target.type === "commit" ? ((d ??= new Describer(q.repo, { ...o, quiet: true })).tryDescribe(target.oid) ?? "") : "";
    });
  },
  rest: (q) => {
    none(q);
    throw fatal(`this command reject atom %(${q.shown})`);
  },
  signature: (q) => {
    const part = q.arg === null ? (c: SignatureCheck): BStr => c.output : Object.hasOwn(SIGNATURE_PARTS, q.arg) ? SIGNATURE_PARTS[q.arg] : undefined;
    if (!part) throw unrecognized(q.name, q.arg!);
    const seen = new WeakMap<ObjectView, SignatureCheck>();
    return ofObject(q, (o) => {
      if (o.type !== "commit") return "";
      let c = seen.get(o);
      if (!c) seen.set(o, (c = checkCommitSignature(q.repo, o.raw)));
      return part(c);
    });
  },
  align: (q) => structure(alignment(q)),
  if: (q) => {
    if (q.arg === null) return structure({ t: "if", equals: null, negate: false });
    const m = /^(not)?equals=([^]*)$/.exec(q.arg);
    if (!m) throw unrecognized(q.name, q.arg);
    return structure({ t: "if", equals: m[2]!, negate: !!m[1] });
  },
  then: () => structure({ t: "then" }),
  else: () => structure({ t: "else" }),
  end: () => structure({ t: "end" }),
};
