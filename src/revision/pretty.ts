import { formatTrailers, TrailerConfig, type TrailerFormat } from "../commit/trailers.js";
import { checkCommitSignature, type SignatureCheck } from "../commit/signature.js";
import { splitIdent, type SplitIdent } from "../ident.js";
import { mailmap } from "../mailmap.js";
import type { DisplayNotes } from "../notes.js";
import { splitMessage } from "../objects/commit.js";
import type { Oid } from "../objects/hash.js";
import type { ReflogEntry } from "../refs/backend.js";
import type { Repository } from "../repository.js";
import { bin, trimEndBytes, type BStr } from "../util/bytes.js";
import { GREEN, BLUE, parseColor, RED, RESET } from "../util/color.js";
import { terminalColumns } from "../util/column.js";
import { DATE_NORMAL, formatDate, type DateMode } from "../util/date.js";
import { fatal } from "../util/errors.js";
import { displayWidth, escapeLength, isUtf8, truncate, wrapText, type Cut } from "../util/width.js";
import { reencode, sameEncoding } from "../worktree/convert.js";
import { decorationColors, defaultDecorations, type Decorations, type DecorationStyle } from "./decorations.js";
import { Describer } from "./describe.js";
import { mailbox, mimeHeaders, nonAscii, subjectHeader } from "./email.js";
import type { MatchHighlighter } from "./message-filter.js";
import { revisions } from "./parse.js";

export type PrettyKind = "raw" | "medium" | "short" | "full" | "fuller" | "oneline" | "reference" | "email" | "mboxrd" | "user";
export interface PrettyFormat {
  kind: PrettyKind;
  /** The format string for "user". */
  text?: BStr;
  /** "tformat" ends every record with a newline; "format" puts one between records. */
  terminator?: boolean;
}

export interface EmailOptions {
  /** With its trailing space: "[PATCH 1/2] ". */
  subjectPrefix?: BStr;
  /** Send as this person; the author moves into the text where different. */
  from?: { name: BStr; email: BStr } | null;
  /** Name the author in the text even when it is the sender. */
  forceInBodyFrom?: boolean;
  encodeHeaders?: boolean;
  /** Add MIME headers even if the message does not need them. */
  mime?: boolean;
  /** Further header lines, each with its newline. */
  headers?: BStr;
  /** Keep the line breaks of the subject. */
  preserveSubject?: boolean;
  /** Replaces the MIME headers of a mail that has its patch in another part; up to the text of the message. */
  parts?: BStr;
  /** Adds to the message. */
  sign?: (message: BStr) => BStr;
}

export interface PrettyOptions {
  date?: DateMode;
  /** Digits for %h and friends; null for full names. */
  abbrev?: number | null;
  color?: boolean;
  /** Output encoding; default i18n.logOutputEncoding. "" converts nothing. */
  encoding?: BStr;
  /** How many more times %(describe) is filled in; it takes long. */
  describes?: { left: number };
  /** Columns between tab stops; 0 keeps tabs. The default depends on the format. */
  expandTabs?: number;
  /** Canonical names in the built-in formats. */
  mailmap?: boolean;
  decorations?: Decorations;
  /** Whether %N, %S and %(count) mean something here; otherwise they stay as they are. */
  notes?: boolean;
  source?: boolean;
  series?: boolean;
  email?: EmailOptions;
  /** Marks what a search has found. */
  highlight?: MatchHighlighter;
}

/** What a history walk knows about a commit beyond the object. */
export interface CommitExtras {
  /** For %m. */
  mark?: BStr;
  /** The revision argument that led here. */
  source?: BStr;
  /** Parents after simplification. */
  parents?: readonly Oid[];
  notes?: () => BStr;
  reflog?: { selector: BStr; shortSelector: BStr; entry: ReflogEntry };
  count?: number;
  total?: number;
  /** Where lines start, for padding up to a column. */
  column?: number;
}

const BUILTIN: Record<string, PrettyFormat> = {
  raw: { kind: "raw" },
  medium: { kind: "medium" },
  short: { kind: "short" },
  full: { kind: "full" },
  fuller: { kind: "fuller" },
  oneline: { kind: "oneline", terminator: true },
  reference: { kind: "reference", text: "%C(auto)%h (%s, %as)", terminator: true },
  email: { kind: "email" },
  mboxrd: { kind: "mboxrd" },
};

/** The value of --pretty / --format, including names from pretty.* configuration. */
export function parsePretty(repo: Repository, spec: BStr): PrettyFormat {
  const f = tryParsePretty(repo, spec);
  if (!f) throw fatal(`invalid --pretty format: ${spec}`);
  return f;
}

function tryParsePretty(repo: Repository, spec: BStr): PrettyFormat | null {
  if (spec === "") return { kind: "user", text: "", terminator: true };
  const first = userFormat(spec);
  if (first) return first;
  if (spec.includes("%")) return { kind: "user", text: spec, terminator: true };
  const names = new Map<BStr, PrettyFormat | { alias: BStr }>(Object.entries(BUILTIN));
  for (const e of repo.config.entries) {
    if (!e.key.startsWith("pretty.")) continue;
    const name = e.key.slice(7);
    if (name in BUILTIN) continue;
    const v = e.value ?? "";
    names.set(name, userFormat(v) ?? (v.includes("%") ? { kind: "user", text: v, terminator: true } : { alias: v }));
  }
  const find = (n: BStr): PrettyFormat | { alias: BStr } | null => {
    const l = n.toLowerCase();
    let best: BStr | null = null;
    // The shortest name that starts like this; an exact one is the shortest possible.
    for (const k of names.keys()) if (k.toLowerCase().startsWith(l) && (best === null || k.length < best.length)) best = k;
    return best === null ? null : names.get(best)!;
  };
  let f = find(spec);
  for (let depth = 0; f && "alias" in f; depth++) {
    if (depth > names.size) throw fatal(`invalid --pretty format: '${spec}' references an alias which points to itself`);
    f = find(f.alias);
  }
  return f as PrettyFormat | null;
}

function userFormat(spec: BStr): PrettyFormat | null {
  const m = /^(t?)format:/.exec(spec);
  return m ? { kind: "user", text: spec.slice(m[0].length), terminator: m[1] === "t" } : null;
}

/** Formats that are one line per commit. */
export const isOneline = (f: PrettyFormat): boolean => f.kind === "oneline" || f.kind === "reference";

/** Name of the encoding that log output is converted to. */
export function outputEncoding(repo: Repository): BStr {
  return repo.config.get("i18n.logoutputencoding") ?? repo.config.get("i18n.commitencoding") ?? "UTF-8";
}

const UTF8 = "UTF-8";

/** A commit while it is being formatted. */
class View {
  readonly raw: BStr;
  /** Where the headers end. */
  private readonly headEnd: number;
  private authorId?: SplitIdent | null;
  private committerId?: SplitIdent | null;
  private parts?: { subject: BStr; body: BStr };
  private sig?: SignatureCheck;

  constructor(
    readonly repo: Repository,
    readonly oid: Oid,
    readonly x: CommitExtras,
    /** Encoding to have the text in; "" for no conversion. */
    encoding: BStr,
  ) {
    let raw = bin(repo.odb.read(oid, "commit").data);
    this.encoding = header(raw, "encoding");
    const from = this.encoding ?? UTF8;
    if (encoding !== "") {
      const t = sameEncoding(from, encoding) ? raw : reencode(raw, from, encoding);
      if (t !== null) {
        raw = t;
        if (this.encoding !== null) {
          const to = sameEncoding(encoding, UTF8) ? "" : `encoding ${encoding}\n`;
          const end = headerEnd(t);
          raw = t.slice(0, end).replace(/^encoding [^\n]*\n/m, () => to) + t.slice(end);
        }
      }
    }
    this.raw = raw;
    this.headEnd = headerEnd(raw);
  }
  /** As recorded in the commit. */
  readonly encoding: BStr | null;

  get headers(): BStr {
    return this.raw.slice(0, this.headEnd);
  }
  get message(): BStr {
    return this.raw.slice(this.headEnd + 1);
  }
  get author(): SplitIdent | null {
    return this.authorId === undefined ? (this.authorId = splitIdent(header(this.raw, "author") ?? "")) : this.authorId;
  }
  get committer(): SplitIdent | null {
    return this.committerId === undefined ? (this.committerId = splitIdent(header(this.raw, "committer") ?? "")) : this.committerId;
  }
  get split(): { subject: BStr; body: BStr } {
    return (this.parts ??= splitMessage(this.message));
  }
  get signature(): SignatureCheck {
    return (this.sig ??= checkCommitSignature(this.repo, bin(this.repo.odb.read(this.oid, "commit").data)));
  }
  get parents(): readonly Oid[] {
    return this.x.parents ?? this.repo.node(this.oid).parents;
  }
}

function headerEnd(raw: BStr): number {
  if (raw.startsWith("\n")) return 0;
  const i = raw.indexOf("\n\n");
  return i < 0 ? raw.length : i + 1;
}
function header(raw: BStr, key: BStr): BStr | null {
  const end = headerEnd(raw);
  for (let at = 0; at < end; ) {
    const nl = raw.indexOf("\n", at);
    const stop = nl < 0 ? raw.length : nl;
    if (raw.startsWith(key + " ", at)) return raw.slice(at + key.length + 1, stop);
    at = stop + 1;
  }
  return null;
}

const firstLine = (message: BStr): BStr => messageLines(message, true)[0] ?? "";

/** Characters fit for a file name, runs of others becoming "-". */
export function sanitizeSubject(s: BStr): BStr {
  return s
    .replace(/[^A-Za-z0-9._]+/g, "-")
    .replace(/\.{2,}/g, ".")
    .replace(/^-|[.-]+$/g, "");
}

type Getter = (v: View, auto: boolean) => BStr;

interface Pad {
  align: "left" | "right" | "steal" | "both";
  /** Up to a column of the line instead of a width. */
  column: boolean;
  size: number;
  cut: Cut | null;
}
type Step =
  | { t: "val"; get: Getter }
  /** Widen what comes next. */
  | { t: "pad"; pad: Pad }
  /** Use up the padding with nothing in it. */
  | { t: "fill"; align?: Pad["align"] }
  | { t: "wrap"; width: number; first: number; rest: number }
  | { t: "color"; s: BStr }
  | { t: "auto" };
/** Text, or a %-directive with the character that ties it to its surroundings. */
type Piece = BStr | { magic: BStr; steps: Step[] };

const PAD_CUTS: Record<string, Cut> = { trunc: "right", ltrunc: "left", mtrunc: "middle" };
const BASIC_COLORS: readonly [BStr, BStr][] = [
  ["red", RED],
  ["green", GREEN],
  ["blue", BLUE],
  ["reset", RESET],
];

/** A format string made ready for many commits. */
class Template {
  private readonly pieces: Piece[] = [];
  private steps: Step[] = [];
  /** Where in the source the next piece starts. */
  private at = 0;
  /** A padding directive is waiting for something to pad. */
  private pending = false;
  /** How the last padding directive cut; one that names an unknown way repeats it. */
  private cut: Cut | null = null;

  constructor(
    private readonly src: BStr,
    private readonly p: PrettyPrinter,
  ) {
    while (this.at < src.length) this.next();
  }

  private lit(s: BStr): void {
    const n = this.pieces.length - 1;
    if (typeof this.pieces[n] === "string") this.pieces[n] += s;
    else if (s !== "") this.pieces.push(s);
  }
  private push(s: Step): void {
    this.steps.push(s);
  }
  private fill(align?: Pad["align"]): void {
    if (this.pending) this.push({ t: "fill", ...(align ? { align } : {}) });
    this.pending = false;
  }

  private next(): void {
    const { src } = this;
    const pc = src.indexOf("%", this.at);
    if (pc !== this.at) {
      this.lit(src.slice(this.at, pc < 0 ? src.length : pc));
      this.at = pc < 0 ? src.length : pc;
      return;
    }
    if (src[pc + 1] === "%") {
      this.lit("%");
      this.at += 2;
      return;
    }
    let at = pc + 1;
    let magic = "";
    if (src[at] === "+" || src[at] === "-" || src[at] === " ") {
      if (src[at + 1] === "w") {
        this.lit("%");
        this.at = at;
        return;
      }
      magic = src[at++]!;
    }
    this.steps = [];
    const waiting = this.pending;
    let n = this.placeholder(at);
    const colored = this.steps[0]?.t === "color" || this.steps[0]?.t === "auto";
    // Padding looks past colors for its text; what follows them is read without its "%".
    while (this.pending && colored && n > 0) {
      const last = this.steps[this.steps.length - 1]!.t;
      if (last !== "color" && last !== "auto") break;
      if (src[at + n] !== "%") {
        this.fill();
        break;
      }
      const m = this.placeholder(at + n + 1);
      if (m === 0) this.fill();
      n += 1 + m;
    }
    if (n === 0 && waiting) this.fill();
    if (this.steps.length || magic !== "") this.pieces.push({ magic, steps: this.steps });
    if (n === 0 && magic === "") this.lit("%");
    this.at = at + n;
  }

  /** Handle what follows "%"; the number of characters used, or 0 when it means nothing. */
  private placeholder(at: number): number {
    const { src } = this;
    switch (src[at]) {
      case "<":
      case ">": {
        const p = parsePad(src, at, () => this.p.columns, this.cut);
        if (!p) return 0;
        this.cut = p.pad.cut;
        if (this.pending) this.fill(p.pad.align);
        else {
          this.push({ t: "pad", pad: p.pad });
          this.pending = true;
        }
        return p.used;
      }
      case "w": {
        const m = /^w\((?:([^),]*)(?:,([^),]*)(?:,([^),]*))?)?)?\)/.exec(src.slice(at));
        if (!m) return 0;
        const nums = [m[1], m[2], m[3]].map((x) => (x === undefined || x === "" ? 0 : /^[ \t\n]*[+-]?\d+$/.test(x) ? Number(x) : NaN));
        if (nums.some((x) => !(x >= 0 && x <= WIDEST))) return 0;
        this.pending = false;
        this.push({ t: "wrap", width: nums[0]!, first: nums[1]!, rest: nums[2]! });
        return m[0].length;
      }
      case "C":
        return this.color(at);
    }
    const g = this.getter(at);
    if (!g) return 0;
    this.push({ t: "val", get: g.get });
    this.pending = false;
    return g.used;
  }

  private color(at: number): number {
    const { src } = this;
    const { color } = this.p;
    if (src[at + 1] === "(") {
      const end = src.indexOf(")", at + 2);
      if (end < 0) return 0;
      let spec = src.slice(at + 2, end);
      const used = end + 1 - at;
      if (spec === "auto") {
        this.push(color ? { t: "auto" } : { t: "color", s: "" });
        return used;
      }
      let on = color;
      if (spec.startsWith("auto,")) spec = spec.slice(5);
      else if (spec.startsWith("always,")) {
        on = true;
        spec = spec.slice(7);
      }
      let s = "";
      if (on) {
        const c = parseColor(spec);
        if (c === null) {
          this.p.repo.ctx.error(`invalid color value: ${spec}`);
          throw fatal("unable to parse --pretty format");
        }
        s = c;
      }
      this.push({ t: "color", s });
      return used;
    }
    for (const [name, seq] of BASIC_COLORS) {
      if (src.startsWith(name, at + 1)) {
        this.push({ t: "color", s: color ? seq : "" });
        return 1 + name.length;
      }
    }
    return 0;
  }

  private getter(at: number): { get: Getter; used: number } | null {
    const { src, p } = this;
    const { repo } = p;
    const c = src[at];
    if (c === undefined) return null;
    const simple = (get: Getter, used = 1): { get: Getter; used: number } => ({ get, used });
    const hash = (get: (v: View) => BStr): { get: Getter; used: number } => {
      const { commit } = decorationColors(repo);
      return simple((v, auto) => (auto ? commit + get(v) + RESET : get(v)));
    };
    switch (c) {
      case "n":
        return simple(() => "\n");
      case "x": {
        const h = /^[0-9a-fA-F]{2}/.exec(src.slice(at + 1, at + 3));
        if (!h) return null;
        const s = String.fromCharCode(parseInt(h[0], 16));
        return simple(() => s, 3);
      }
      case "H":
        return hash((v) => v.oid);
      case "h":
        return hash((v) => p.short(v.oid));
      case "T":
        return simple((v) => repo.node(v.oid).tree);
      case "t":
        return simple((v) => p.short(repo.node(v.oid).tree));
      case "P":
        return simple((v) => v.parents.join(" "));
      case "p":
        return simple((v) => v.parents.map((x) => p.short(x)).join(" "));
      case "m":
        return simple((v) => v.x.mark ?? ">");
      case "d":
        return simple((v, auto) => p.decorations.format(v.oid, auto));
      case "D":
        return simple((v, auto) => p.decorations.format(v.oid, auto, { prefix: "", suffix: "" }));
      case "S":
        return p.o.source ? simple((v) => v.x.source ?? "") : null;
      case "e":
        return simple((v) => v.encoding ?? "");
      case "s":
        return simple((v) => v.split.subject);
      case "f":
        return simple((v) => sanitizeSubject(firstLine(v.message)));
      case "b":
        return simple((v) => v.split.body);
      case "B":
        return simple((v) => v.message);
      case "N":
        return p.o.notes ? simple((v) => v.x.notes?.() ?? "") : null;
      case "g":
        return this.reflog(src[at + 1]);
      case "G":
        return signatureField(src[at + 1]);
      case "a":
      case "c":
        return this.person(c, src[at + 1]);
      case "(":
        return this.named(at);
    }
    return null;
  }

  private reflog(c: BStr | undefined): { get: Getter; used: number } | null {
    const { repo } = this.p;
    const get = (f: (r: NonNullable<CommitExtras["reflog"]>) => BStr): { get: Getter; used: number } => ({ get: (v) => (v.x.reflog ? f(v.x.reflog) : ""), used: 2 });
    switch (c) {
      case "D":
        return get((r) => r.selector);
      case "d":
        return get((r) => r.shortSelector);
      case "s":
        return get((r) => r.entry.message.split("\n")[0]!);
      case "n":
      case "N":
      case "e":
      case "E":
        return get((r) => {
          const id = splitIdent(r.entry.who.includes("<") ? r.entry.who : "") ?? { name: "", email: "" };
          const m = c === "N" || c === "E" ? mailmap(repo).map(id.name, id.email) : id;
          return c === "n" || c === "N" ? m.name : m.email;
        });
    }
    return null;
  }

  private person(who: "a" | "c", f: BStr | undefined): { get: Getter; used: number } | null {
    const { p } = this;
    const id = (v: View): SplitIdent | null => (who === "a" ? v.author : v.committer);
    const field = (g: (i: SplitIdent) => BStr): { get: Getter; used: number } => ({
      used: 2,
      get: (v) => {
        const i = id(v);
        return i ? g(i) : "";
      },
    });
    const date = (mode: DateMode): { get: Getter; used: number } => field((i) => (i.date ? formatDate(i.date, mode, p.repo.ctx.clock) : ""));
    const mapped = (i: SplitIdent): { name: BStr; email: BStr } => mailmap(p.repo).map(i.name, i.email);
    const local = (e: BStr): BStr => {
      const at = e.indexOf("@");
      return at < 0 ? e : e.slice(0, at);
    };
    switch (f) {
      case "n":
        return field((i) => i.name);
      case "N":
        return field((i) => mapped(i).name);
      case "e":
        return field((i) => i.email);
      case "E":
        return field((i) => mapped(i).email);
      case "l":
        return field((i) => local(i.email));
      case "L":
        return field((i) => local(mapped(i).email));
      case "d":
        return date(p.date);
      case "D":
        return date({ type: "rfc", local: false });
      case "r":
        return date({ type: "relative", local: false });
      case "t":
        return field((i) => i.rawDate.split(" ")[0]!);
      case "i":
        return date({ type: "iso", local: false });
      case "I":
        return date({ type: "iso-strict", local: false });
      case "s":
        return date({ type: "short", local: false });
      case "h":
        return date({ type: "human", local: false });
    }
    return null;
  }

  /** %(name:options) */
  private named(at: number): { get: Getter; used: number } | null {
    const { src, p } = this;
    const m = /^\((trailers|decorate|describe|count|total)([):])/.exec(src.slice(at, at + 11));
    if (!m) return null;
    const args = m[2] === ")" ? { list: [], end: at + m[0].length } : splitArguments(src, at + m[0].length);
    if (!args) return null;
    const used = args.end - at;
    switch (m[1]) {
      case "trailers": {
        const f = trailerArguments(args.list);
        if (!f) return null;
        const cfg = p.trailerConfig;
        return { used, get: (v) => formatTrailers(v.message, cfg, f) };
      }
      case "decorate": {
        const style: DecorationStyle = {};
        for (const [k, v] of args.list) {
          if (k !== "prefix" && k !== "suffix" && k !== "separator" && k !== "pointer" && k !== "tag") return null;
          style[k] = literalCodes(v ?? "");
        }
        return { used, get: (v, auto) => p.decorations.format(v.oid, auto, style) };
      }
      case "describe": {
        const o: { tags: boolean; abbrev: number | null; match: BStr[]; exclude: BStr[] } = { tags: false, abbrev: null, match: [], exclude: [] };
        for (const [k, v] of args.list) {
          if (k === "tags") {
            const b = boolArgument(v);
            if (b === null) return null;
            o.tags = b;
          } else if (k === "abbrev" && v !== null && /^\d+$/.test(v)) o.abbrev = Number(v);
          else if ((k === "match" || k === "exclude") && v !== null && v !== "") o[k].push(v);
          else return null;
        }
        if (p.o.describes && p.o.describes.left-- <= 0) return null;
        let d: Describer | null = null;
        return { used, get: (v) => (d ??= new Describer(p.repo, o)).tryDescribe(v.oid) ?? "" };
      }
    }
    if (args.list.length || m[2] === ":") return null;
    if (!p.o.series) return { used, get: () => "0" };
    return { used, get: (v) => String((m[1] === "count" ? v.x.count : v.x.total) ?? 0) };
  }

  expand(v: View): BStr {
    let out = "";
    let pad = null as Pad | null;
    let auto = false;
    let wrap = { width: 0, first: 0, rest: 0 };
    let wrapFrom = 0;
    const rewrap = (): void => {
      if (!wrap.width && !wrap.first && !wrap.rest) return;
      out = out.slice(0, wrapFrom) + wrapText(out.slice(wrapFrom), wrap.first, wrap.rest, wrap.width);
    };
    for (const p of this.pieces) {
      if (typeof p === "string") {
        out += p;
        continue;
      }
      const before = out.length;
      // Colors between a padding directive and its text are padded with it.
      let lead = "";
      for (const s of p.steps) {
        switch (s.t) {
          case "color":
          case "auto": {
            const c = s.t === "color" ? s.s : (pad ? lead : out) !== "" ? RESET : "";
            if (pad) lead += c;
            else out += c;
            auto = s.t === "auto";
            break;
          }
          case "pad":
            pad = s.pad;
            break;
          case "wrap": {
            const same = s.width === wrap.width && s.first === wrap.first && s.rest === wrap.rest;
            if (!same && !pad) rewrap();
            if (!same) [wrap, wrapFrom] = [s, pad ? lead.length : out.length];
            if (pad) [out, pad] = [applyPad(out, lead, pad, v.x.column ?? 0), null];
            break;
          }
          case "fill":
          case "val": {
            const text = s.t === "val" ? s.get(v, auto) : "";
            if (pad) [out, pad] = [applyPad(out, lead + text, s.t === "fill" && s.align ? { ...pad, align: s.align } : pad, v.x.column ?? 0), null];
            else out += text;
          }
        }
      }
      if (p.magic === "") continue;
      if (out.length === before) {
        if (p.magic === "-") out = out.replace(/\n+$/, "");
      } else if (p.magic !== "-") out = out.slice(0, before) + (p.magic === "+" ? "\n" : " ") + out.slice(before);
    }
    rewrap();
    return out;
  }
}

/** Larger widths are not taken as such. */
const WIDEST = 16384;

/** An unknown way to cut makes the directive show up as text (nothing is used), yet its width counts. */
function parsePad(src: BStr, at: number, columns: () => number, lastCut: Cut | null): { pad: Pad; used: number } | null {
  const m = /^(<|>>|><|>)(\|?)\(([^)]*)\)/.exec(src.slice(at));
  if (!m) return null;
  const n = /^[ \t\n]*([+-]?\d+)[ ]*(?:,([^)]*))?$/.exec(m[3]!);
  if (!n) return null;
  let size = Number(n[1]);
  if (size > WIDEST) return null;
  const column = m[2] === "|";
  if (column && size < 0) size += columns();
  if (size <= 0) return null;
  const cut = n[2] === undefined ? null : PAD_CUTS[n[2]];
  const known = cut !== undefined;
  const align = m[1] === "<" ? "left" : m[1] === ">" ? "right" : m[1] === ">>" ? "steal" : "both";
  return { pad: { align, column, size, cut: known ? cut : lastCut }, used: known ? m[0].length : 0 };
}

/** Append `s` to `out` with blanks up to the wanted width. */
function applyPad(out: BStr, s: BStr, p: Pad, column: number): BStr {
  let size = p.size;
  if (p.column) size -= column + displayWidth(out.slice(out.lastIndexOf("\n") + 1));
  let width = displayWidth(s);
  if (p.align === "steal") {
    // Blanks before the text make room for it, also those behind color codes.
    let tail = "";
    while (width > size && out.length > 1) {
      if (out.endsWith(" ")) {
        out = out.slice(0, -1);
        size++;
        continue;
      }
      const esc = out.endsWith("m") ? out.lastIndexOf("\x1b") : -1;
      if (esc < 0 || escapeLength(out, esc) !== out.length - esc) break;
      tail = out.slice(esc) + tail;
      out = out.slice(0, esc);
    }
    out += tail;
  }
  size = Math.max(0, size);
  if (width > size) {
    if (!p.cut) return out + s;
    s = truncate(s, size, p.cut);
    width = displayWidth(s);
  }
  const gap = Math.max(0, size - width);
  if (p.align === "left") return out + s + " ".repeat(gap);
  const lead = p.align === "both" ? gap >> 1 : gap;
  return out + " ".repeat(lead) + s + " ".repeat(gap - lead);
}

/** `name=value,flag,...)` starting at `at`. */
function splitArguments(src: BStr, at: number): { list: [BStr, BStr | null][]; end: number } | null {
  const end = src.indexOf(")", at);
  if (end < 0) return null;
  const list: [BStr, BStr | null][] = [];
  const parts = src.slice(at, end).split(",");
  if (parts[parts.length - 1] === "") parts.pop();
  for (const x of parts) {
    const eq = x.indexOf("=");
    list.push(eq < 0 ? [x, null] : [x.slice(0, eq), x.slice(eq + 1)]);
  }
  return { list, end: end + 1 };
}

function boolArgument(v: BStr | null): boolean | null {
  if (v === null) return true;
  if (/^(true|yes|on|1)$/i.test(v)) return true;
  return /^(false|no|off|0|)$/i.test(v) ? false : null;
}

/** %n and %xNN inside option values. */
function literalCodes(s: BStr): BStr {
  return s.replace(/%(?:n|x([0-9a-fA-F]{2})|%)/g, (m, h: string | undefined) => (h !== undefined ? String.fromCharCode(parseInt(h, 16)) : m === "%n" ? "\n" : "%"));
}

function trailerArguments(list: readonly [BStr, BStr | null][]): TrailerFormat | null {
  const f: { -readonly [K in keyof TrailerFormat]: TrailerFormat[K] } = {};
  const keys: BStr[] = [];
  for (const [k, v] of list) {
    switch (k) {
      case "key":
        if (v === null) return null;
        keys.push(v.replace(/:$/, ""));
        f.onlyTrailers = true;
        break;
      case "separator":
        f.separator = literalCodes(v ?? "");
        break;
      case "key_value_separator":
        f.keyValueSeparator = literalCodes(v ?? "");
        break;
      case "only":
      case "unfold":
      case "keyonly":
      case "valueonly": {
        const b = boolArgument(v);
        if (b === null) return null;
        f[k === "only" ? "onlyTrailers" : k === "unfold" ? "unfold" : k === "keyonly" ? "keyOnly" : "valueOnly"] = b;
        break;
      }
      default:
        return null;
    }
  }
  if (keys.length) f.keys = keys;
  return f;
}

function signatureField(c: BStr | undefined): { get: Getter; used: number } | null {
  const get = (f: (s: SignatureCheck) => BStr): { get: Getter; used: number } => ({ get: (v) => f(v.signature), used: 2 });
  switch (c) {
    case "G":
      return get((s) => s.output);
    case "?":
      return get((s) => s.result);
    case "S":
      return get((s) => s.signer);
    case "K":
      return get((s) => s.key);
    case "F":
      return get((s) => s.fingerprint);
    case "P":
      return get((s) => s.primaryKey);
    case "T":
      return get((s) => s.trust);
  }
  return null;
}

/** Formats commits. Make one and use it for all commits of a command. */
export class PrettyPrinter {
  readonly color: boolean;
  readonly date: DateMode;
  readonly encoding: BStr;
  private readonly template: Template | null;
  private trailerCfg: TrailerConfig | null = null;

  constructor(
    readonly repo: Repository,
    readonly format: PrettyFormat,
    readonly o: PrettyOptions = {},
  ) {
    this.color = o.color ?? false;
    this.date = o.date ?? DATE_NORMAL;
    this.encoding = o.encoding ?? outputEncoding(repo);
    let text = format.text;
    if (format.kind === "reference" && o.date) text = "%C(auto)%h (%s, %ad)";
    this.template = text === undefined ? null : new Template(text, this);
  }

  get decorations(): Decorations {
    return this.o.decorations ?? defaultDecorations(this.repo);
  }
  get trailerConfig(): TrailerConfig {
    return (this.trailerCfg ??= new TrailerConfig(this.repo.config, this.repo.ctx));
  }
  get columns(): number {
    return terminalColumns(this.repo.ctx);
  }
  short(oid: Oid): BStr {
    const { abbrev } = this.o;
    return abbrev === null ? oid : revisions(this.repo).abbrev(oid, abbrev ?? null);
  }

  /** Notes of a commit in the output encoding, with headings or, for %N, without. */
  notes(from: DisplayNotes, oid: Oid, raw: boolean): BStr {
    const plain = this.encoding === "" || sameEncoding(this.encoding, UTF8);
    // Formats are converted as a whole.
    return from.format(oid, raw, plain || raw ? undefined : (s) => reencode(s, UTF8, this.encoding) ?? s);
  }

  /** Everything after the "commit <id>" line. Built-in formats end with a newline, the others do not. */
  print(oid: Oid, x: CommitExtras = {}): BStr {
    if (this.template) {
      const s = this.template.expand(new View(this.repo, oid, x, UTF8));
      return this.encoding === "" || sameEncoding(this.encoding, UTF8) ? s : (reencode(s, UTF8, this.encoding) ?? s);
    }
    const v = new View(this.repo, oid, x, this.encoding);
    switch (this.format.kind) {
      case "oneline":
        return v.split.subject;
      case "email":
      case "mboxrd":
        return this.email(v);
      case "raw":
        return v.headers + this.indented(v, 0);
    }
    return this.header(v) + this.indented(v, 8);
  }

  private indented(v: View, tabs: number): BStr {
    const stops = this.o.expandTabs ?? (this.format.kind === "short" ? 0 : tabs);
    const lines = messageLines(v.message, this.format.kind === "short");
    if (!lines.length) return "";
    let out = "\n";
    for (const l of lines) out += "    " + this.line(l, stops) + "\n";
    return out;
  }
  private line(l: BStr, stops: number): BStr {
    const paint = (s: BStr): BStr => this.o.highlight?.paint("message", s) ?? s;
    return stops ? expandTabs(l, stops, paint) : paint(l);
  }

  private person(i: SplitIdent): { name: BStr; email: BStr } {
    return this.o.mailmap ? mailmap(this.repo).map(i.name, i.email) : i;
  }

  /** The lines about who made a tag. */
  tagger(ident: BStr): BStr {
    const i = splitIdent(ident);
    if (!i) return "";
    const { kind } = this.format;
    const { name, email } = this.person(i);
    const mail = kind === "email" || kind === "mboxrd";
    const date = (mode: DateMode): BStr => formatDate(i.date ?? { time: 0, tz: 0 }, mode, this.repo.ctx.clock);
    if (mail) return `${mailbox("From", name, email, this.encoding, this.o.email?.encodeHeaders ?? true)}\nDate: ${date({ type: "rfc", local: false })}\n`;
    if (kind === "fuller") return `Tagger:     ${name} <${email}>\nTaggerDate: ${date(this.date)}\n`;
    return `Tagger: ${name} <${email}>\n` + (kind === "medium" ? `Date:   ${date(this.date)}\n` : "");
  }

  private header(v: View): BStr {
    const { kind } = this.format;
    let out = "";
    if (v.parents.length > 1) out += "Merge:" + v.parents.map((p) => " " + this.short(p)).join("") + "\n";
    const line = (label: BStr, what: "author" | "committer"): void => {
      const i = v[what];
      if (!i) return;
      const { name, email } = this.person(i);
      const who = `${name} <${email}>`;
      out += `${label}${this.o.highlight?.paint(what, who) ?? who}\n`;
    };
    const date = (i: SplitIdent): BStr => formatDate(i.date ?? { time: 0, tz: 0 }, this.date, this.repo.ctx.clock);
    const wide = kind === "fuller";
    line(wide ? "Author:     " : "Author: ", "author");
    if (kind === "medium" && v.author) out += `Date:   ${date(v.author)}\n`;
    if (wide && v.author) out += `AuthorDate: ${date(v.author)}\n`;
    if (kind === "full" || wide) line(wide ? "Commit:     " : "Commit: ", "committer");
    if (wide && v.committer) out += `CommitDate: ${date(v.committer)}\n`;
    return out;
  }

  private email(v: View): BStr {
    const e = this.o.email ?? {};
    const encode = e.encodeHeaders ?? true;
    const charset = this.encoding;
    const message = e.sign ? e.sign(v.message) : v.message;
    const { subject, rest } = /^[ \t\n\r]*$/.test(v.message) ? { subject: "", rest: messageLines(message, false) } : emailSubject(message, e.preserveSubject ?? false);
    let out = "";
    let inBody = "";
    if (v.author) {
      const who = this.person(v.author);
      let from = who;
      if (e.from && (e.forceInBodyFrom || e.from.name !== who.name || e.from.email !== who.email)) {
        from = e.from;
        inBody = `From: ${who.name} <${who.email}>\n\n`;
      } else if (e.from) from = e.from;
      out += mailbox("From", from.name, from.email, charset, encode) + "\n";
      out += `Date: ${formatDate(v.author.date ?? { time: 0, tz: 0 }, { type: "rfc", local: false }, this.repo.ctx.clock)}\n`;
    }
    out += subjectHeader(e.subjectPrefix ?? "[PATCH] ", subject, charset, encode) + "\n";
    if (e.parts !== undefined) out += (e.headers ?? "") + e.parts;
    else out += (e.mime || nonAscii(message) || nonAscii(inBody) ? mimeHeaders(charset) : "") + (e.headers ?? "");
    out += "\n" + inBody;
    if (subject === "" || !rest.length) out = `${trimEndBytes(out)}\n\n`;
    const quote = this.format.kind === "mboxrd";
    const tabs = this.o.expandTabs ?? 0;
    for (const l of rest) out += (quote && /^>*From /.test(l) ? ">" : "") + this.line(l, tabs) + "\n";
    return out;
  }
}

/** Lines of a message without blank ones at either end. */
export function messageLines(message: BStr, firstParagraph: boolean): BStr[] {
  const lines = message.split("\n").map(trimEndBytes);
  let a = 0;
  let b = lines.length;
  while (a < b && lines[a] === "") a++;
  while (b > a && lines[b - 1] === "") b--;
  if (firstParagraph) {
    const blank = lines.indexOf("", a);
    if (blank >= 0 && blank < b) b = blank;
  }
  return lines.slice(a, b);
}

export function emailSubject(message: BStr, keepLines: boolean): { subject: BStr; rest: BStr[] } {
  const lines = messageLines(message, false);
  let n = lines.indexOf("");
  if (n < 0) n = lines.length;
  const subject = lines.slice(0, n).join(keepLines ? "\n" : " ");
  while (lines[n] === "") n++;
  return { subject, rest: lines.slice(n) };
}

function expandTabs(line: BStr, stops: number, paint: (s: BStr) => BStr): BStr {
  let out = "";
  let col = 0;
  let from = 0;
  for (let tab = line.indexOf("\t"); tab >= 0; tab = line.indexOf("\t", from)) {
    const part = line.slice(from, tab);
    // Columns are unknown behind control characters and bytes that are not text.
    if (/[\x00-\x1f\x7f]|\xc2[\x80-\x9f]/.test(part) || !isUtf8(part)) break;
    col += displayWidth(part);
    const gap = stops - (col % stops);
    out += paint(part) + " ".repeat(gap);
    col += gap;
    from = tab + 1;
  }
  return out + paint(line.slice(from));
}

/** One commit in the given format, without the "commit <id>" line that log adds. */
export function formatCommit(repo: Repository, oid: Oid, format: PrettyFormat, o: PrettyOptions = {}, x: CommitExtras = {}): BStr {
  return new PrettyPrinter(repo, format, o).print(oid, x);
}
/** Whether a format has %N in it. */
export function asksForNotes(f: PrettyFormat): boolean {
  return f.kind === "user" && /^(?:[^%]|%[^-+ N]|%[-+ ][^N])*%[-+ ]?N/.test(f.text ?? "");
}
/** Expand %-placeholders for a commit. */
export function expandFormat(repo: Repository, oid: Oid, text: BStr, o: PrettyOptions = {}): BStr {
  return formatCommit(repo, oid, { kind: "user", text }, o);
}
