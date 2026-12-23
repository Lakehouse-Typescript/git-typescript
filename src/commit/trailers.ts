import type { Config } from "../config/config.js";
import type { Repository } from "../repository.js";
import type { Context } from "../context.js";
import { isSpaceCode, trimBytes, trimEndBytes, type BStr } from "../util/bytes.js";
import { fatal, GitError } from "../util/errors.js";
import { commentPrefix } from "./message.js";

/** Trailers: the "Signed-off-by: ..." lines at the end of a message. */

export type TrailerWhere = "start" | "end" | "after" | "before";
export type TrailerIfExists = "addIfDifferent" | "addIfDifferentNeighbor" | "add" | "replace" | "doNothing";
export type TrailerIfMissing = "add" | "doNothing";

const WHERE: readonly TrailerWhere[] = ["start", "end", "after", "before"];
const IF_EXISTS: readonly TrailerIfExists[] = ["addIfDifferent", "addIfDifferentNeighbor", "add", "replace", "doNothing"];
const IF_MISSING: readonly TrailerIfMissing[] = ["add", "doNothing"];

const pick = <T extends string>(all: readonly T[], v: BStr): T | null => all.find((x) => x.toLowerCase() === v.toLowerCase()) ?? null;
export const parseWhere = (v: BStr): TrailerWhere | null => pick(WHERE, v);
export const parseIfExists = (v: BStr): TrailerIfExists | null => pick(IF_EXISTS, v);
export const parseIfMissing = (v: BStr): TrailerIfMissing | null => pick(IF_MISSING, v);

interface Rules {
  where: TrailerWhere;
  ifExists: TrailerIfExists;
  ifMissing: TrailerIfMissing;
}
interface Alias extends Rules {
  name: BStr;
  key: BStr | null;
  command: BStr | null;
  cmd: BStr | null;
}

/** The trailer.* part of the configuration. */
export class TrailerConfig {
  separators: BStr = ":";
  readonly defaults: Rules = { where: "end", ifExists: "addIfDifferentNeighbor", ifMissing: "add" };
  readonly aliases: Alias[] = [];
  comment: BStr = "#";

  constructor(config: Config | null, ctx: Context) {
    if (!config) return;
    this.comment = commentPrefix({ config, ctx });
    this.separators = config.get("trailer.separators") ?? ":";
    const bad = (key: BStr, v: BStr): void => ctx.warning(`unknown value '${v}' for key '${key}'`);
    const load = (r: Rules, base: BStr): void => {
      const one = <T>(name: string, parse: (v: BStr) => T | null, set: (v: T) => void): void => {
        for (const e of config.all(`${base}.${name}`)) {
          const v = e.value === null ? null : parse(e.value);
          if (v !== null) set(v);
          else bad(`${base}.${name}`, e.value ?? "");
        }
      };
      one("where", parseWhere, (v) => (r.where = v));
      one("ifexists", parseIfExists, (v) => (r.ifExists = v));
      one("ifmissing", parseIfMissing, (v) => (r.ifMissing = v));
    };
    load(this.defaults, "trailer");
    for (const name of config.subsections("trailer")) {
      const base = `trailer.${name}`;
      const a: Alias = { name, key: null, command: null, cmd: null, ...this.defaults };
      for (const k of ["key", "command", "cmd"] as const) {
        const all = config.all(`${base}.${k}`);
        if (all.length > 1) ctx.warning(`more than one ${base}.${k}`);
        a[k] = all[all.length - 1]?.value ?? null;
      }
      load(a, base);
      this.aliases.push(a);
    }
  }
}

export interface TrailerLine {
  /** null for a line in the block that is no trailer. */
  key: BStr | null;
  /** Value, or the whole line. */
  value: BStr;
  /** Exactly as written, with continuation lines. */
  raw: BStr;
}

export interface TrailerBlock {
  start: number;
  end: number;
  blankBefore: boolean;
  lines: TrailerLine[];
}

const GENERATED = ["Signed-off-by: ", "(cherry picked from commit "];
const CUT_LINE = "------------------------ >8 ------------------------";

const lineEnd = (s: BStr, at: number, end = s.length): number => {
  const i = s.indexOf("\n", at);
  return i < 0 || i >= end ? end : i + 1;
};
const blankLine = (s: BStr): boolean => trimBytes(s) === "";

/** Where the key ends, or -1 when the line is no trailer. */
function separatorAt(line: BStr, separators: BStr): number {
  let gap = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (separators.includes(c)) return c === ":" && line.startsWith("//", i + 1) && !gap ? -1 : i;
    if (!gap && /[A-Za-z0-9-]/.test(c)) continue;
    if (i > 0 && (c === " " || c === "\t")) {
      gap = true;
      continue;
    }
    return -1;
  }
  return -1;
}

/** End of what the user wrote: a "---" line and what follows is a patch, not the message. */
function messageEnd(s: BStr, divider: boolean): number {
  if (!divider) return s.length;
  for (let at = 0; at < s.length; at = lineEnd(s, at)) {
    if (s.startsWith("---", at) && (at + 3 === s.length || isSpaceCode(s.charCodeAt(at + 3)))) return at;
  }
  return s.length;
}

/** Where the message proper ends, before a cut line, comments, blank lines and old "Conflicts:" lists. The first line always belongs to it. */
export function bodyEnd(s: BStr, end: number, comment: BStr): number {
  const cut = `${comment} ${CUT_LINE}\n`;
  let limit = end;
  if (s.startsWith(cut)) limit = 0;
  else {
    const i = s.indexOf("\n" + cut);
    if (i >= 0 && i + 1 < end) limit = i + 1;
  }
  let tail = 0;
  let inConflicts = false;
  for (let at = 0; at < limit; ) {
    const next = lineEnd(s, at, limit);
    if (s.startsWith(comment, at) || s[at] === "\n") {
      if (tail === 0) tail = at;
    } else if (s.startsWith("Conflicts:\n", at)) {
      inConflicts = true;
      if (tail === 0) tail = at;
    } else if (!(inConflicts && s[at] === "\t") && tail > 0) {
      tail = 0;
      inConflicts = false;
    }
    at = next;
  }
  return tail === 0 ? limit : tail;
}

function matchesAlias(key: BStr, a: Alias): boolean {
  const k = key.toLowerCase();
  return a.name.toLowerCase().startsWith(k) || (a.key?.toLowerCase().startsWith(k) ?? false);
}

/** Find and split the trailer block. `divider` false ignores "---" lines. */
export function parseTrailers(text: BStr, cfg: TrailerConfig, divider = true): TrailerBlock {
  const end = bodyEnd(text, messageEnd(text, divider), cfg.comment);
  const start = blockStart(text, end, cfg);
  const lines: TrailerLine[] = [];
  for (let at = start; at < end; ) {
    const next = lineEnd(text, at, end);
    const raw = text.slice(at, next);
    at = next;
    const last = lines[lines.length - 1];
    if (last && last.key !== null && isSpaceCode(raw.charCodeAt(0))) {
      last.raw += raw;
      last.value = trimBytes(last.raw.slice(separatorAt(last.raw, cfg.separators) + 1));
      continue;
    }
    if (raw.startsWith(cfg.comment)) continue;
    const sep = separatorAt(raw, cfg.separators);
    if (sep >= 1) lines.push({ key: trimBytes(raw.slice(0, sep)), value: trimBytes(raw.slice(sep + 1)), raw });
    else lines.push({ key: null, value: raw.replace(/\n$/, ""), raw });
  }
  const before = text.slice(0, start);
  const lastLine = before.slice(before.lastIndexOf("\n", before.length - 2) + 1);
  return { start, end, blankBefore: start > 0 && blankLine(lastLine), lines };
}

function blockStart(text: BStr, end: number, cfg: TrailerConfig): number {
  // The first paragraph is the title and never holds trailers.
  let title = 0;
  while (title < end) {
    const next = lineEnd(text, title, end);
    if (!text.startsWith(cfg.comment, title) && blankLine(text.slice(title, next))) break;
    title = next;
  }
  let onlyBlank = true;
  let known = false;
  let good = 0;
  let other = 0;
  let folded = 0;
  for (let stop = end; stop > title; ) {
    const at = stop < 2 ? 0 : text.lastIndexOf("\n", stop - 2) + 1;
    if (at < title) break;
    const line = text.slice(at, stop);
    const next = stop;
    stop = at;
    if (line.startsWith(cfg.comment)) {
      other += folded;
      folded = 0;
      continue;
    }
    if (blankLine(line)) {
      if (onlyBlank) continue;
      other += folded;
      if ((known && good * 3 >= other) || (good > 0 && other === 0)) return next;
      return end;
    }
    onlyBlank = false;
    if (GENERATED.some((g) => line.startsWith(g))) {
      good++;
      folded = 0;
      known = true;
      continue;
    }
    const sep = separatorAt(line, cfg.separators);
    if (sep >= 1 && !isSpaceCode(line.charCodeAt(0))) {
      good++;
      folded = 0;
      const key = trimEndBytes(line.slice(0, sep));
      known ||= cfg.aliases.some((a) => matchesAlias(key, a));
    } else if (isSpaceCode(line.charCodeAt(0))) folded++;
    else {
      other += 1 + folded;
      folded = 0;
    }
  }
  return end;
}

/** Put a folded value on one line. */
export function unfoldValue(v: BStr): BStr {
  return trimBytes(v.replace(/\n[ \t\r\n]*/g, " "));
}

export interface TrailerFormat {
  onlyTrailers?: boolean;
  unfold?: boolean;
  /** Keys to show, without separator; null for all. */
  keys?: readonly BStr[] | null;
  keyOnly?: boolean;
  valueOnly?: boolean;
  separator?: BStr | null;
  keyValueSeparator?: BStr | null;
}

/** The trailers of a commit or tag message, for %(trailers). */
export function formatTrailers(message: BStr, cfg: TrailerConfig, f: TrailerFormat): BStr {
  const block = parseTrailers(message, cfg, false);
  const plain = !f.onlyTrailers && !f.unfold && !f.keys && !f.keyOnly && !f.valueOnly && f.separator == null && f.keyValueSeparator == null;
  if (plain) return message.slice(block.start, block.end);
  const wanted = f.keys?.map((k) => k.toLowerCase());
  const sep = f.separator ?? null;
  let out = "";
  for (const l of block.lines) {
    let item: BStr;
    if (l.key !== null) {
      if (wanted && !wanted.includes(l.key.toLowerCase())) continue;
      const value = f.unfold ? unfoldValue(l.value) : l.value;
      const mark = cfg.separators.includes(l.key.slice(-1)) ? " " : `${cfg.separators[0] ?? ":"} `;
      item = (f.valueOnly ? "" : l.key) + (f.keyOnly || f.valueOnly ? "" : (f.keyValueSeparator ?? mark)) + (f.keyOnly ? "" : value);
    } else {
      if (f.onlyTrailers) continue;
      item = sep === null ? l.raw.replace(/\n$/, "") : trimEndBytes(l.raw);
    }
    if (sep === null) out += item + "\n";
    else out += (out === "" ? "" : sep) + item;
  }
  return out;
}

export interface NewTrailer {
  /** As typed after --trailer. */
  text: BStr;
  where?: TrailerWhere | null;
  ifExists?: TrailerIfExists | null;
  ifMissing?: TrailerIfMissing | null;
}

export interface TrailerEdit {
  add?: readonly NewTrailer[];
  trimEmpty?: boolean;
  onlyTrailers?: boolean;
  /** Leave out trailers from the command line and configuration. */
  onlyInput?: boolean;
  unfold?: boolean;
  /** Treat "---" as the end of the message. On by default. */
  divider?: boolean;
  /** What comments start with, if not what the configuration says. */
  comment?: BStr;
  /** Do not end the last line when it has no newline. */
  open?: boolean;
}

interface Item extends Rules {
  key: BStr | null;
  value: BStr;
  alias?: Alias;
}

/** Length of a key without the separator and spaces it may end in. */
function keyLength(key: BStr): number {
  let n = key.length;
  while (n > 0 && !/[A-Za-z0-9]/.test(key[n - 1]!)) n--;
  return n;
}
function sameKey(a: Item, b: Item): boolean {
  if (a.key === null || b.key === null) return false;
  const n = Math.min(keyLength(a.key), keyLength(b.key));
  return a.key.slice(0, n).toLowerCase() === b.key.slice(0, n).toLowerCase();
}
const same = (a: Item, b: Item): boolean => sameKey(a, b) && a.value.toLowerCase() === b.value.toLowerCase();

/** What `git interpret-trailers` does to one message. */
export function editTrailers(repo: Repository | null, ctx: Context, input: BStr, o: TrailerEdit): BStr {
  const cfg = new TrailerConfig(repo?.config ?? null, ctx);
  if (o.comment !== undefined) cfg.comment = o.comment;
  const text = o.open || input === "" || input.endsWith("\n") ? input : input + "\n";
  const block = parseTrailers(text, cfg, o.divider ?? true);
  const items: Item[] = [];
  const keyFor = (key: BStr): { key: BStr; alias?: Alias } => {
    const alias = cfg.aliases.find((a) => matchesAlias(key.slice(0, keyLength(key)), a));
    return { key: alias ? (alias.key ?? key) : key, alias };
  };
  for (const l of block.lines) {
    if (l.key === null) {
      if (!o.onlyTrailers) items.push({ key: null, value: l.value, ...cfg.defaults });
      continue;
    }
    const { key } = keyFor(l.key);
    items.push({ key, value: o.unfold ? unfoldValue(l.value) : l.value, ...cfg.defaults });
  }
  if (!o.onlyInput) for (const n of newItems(cfg, ctx, o.add ?? [], keyFor)) place(items, n, repo, ctx);

  let out = "";
  if (!o.onlyTrailers) {
    out = text.slice(0, block.start);
    if (!block.blankBefore) out += "\n";
  }
  for (const it of items) {
    if (it.key === null) {
      out += it.value + "\n";
      continue;
    }
    if (o.trimEmpty && it.value === "") continue;
    if (it.key === "") {
      out += "\n";
      continue;
    }
    const last = trimEndBytes(it.key).slice(-1);
    out += (last !== "" && cfg.separators.includes(last) ? it.key : `${it.key}${cfg.separators[0] ?? ""} `) + it.value + "\n";
  }
  if (!o.onlyTrailers) out += text.slice(block.end);
  return out;
}

function newItems(cfg: TrailerConfig, ctx: Context, add: readonly NewTrailer[], keyFor: (key: BStr) => { key: BStr; alias?: Alias }): Item[] {
  const out: Item[] = [];
  for (const a of cfg.aliases) {
    // Only the older "command" runs without being asked for.
    if (a.command === null) continue;
    out.push({ key: a.key ?? a.name, value: "", alias: a, where: a.where, ifExists: a.ifExists, ifMissing: a.ifMissing });
  }
  for (const n of add) {
    let at = separatorAt(n.text, "=" + cfg.separators);
    if (at < 0) at = n.text.length;
    if (at === 0) {
      ctx.error(`empty trailer token in trailer '${trimBytes(n.text)}'`);
      continue;
    }
    const typed = trimBytes(n.text.slice(0, at));
    const { key, alias } = keyFor(typed);
    const rules = alias ?? cfg.defaults;
    out.push({
      key,
      value: trimBytes(n.text.slice(at + 1)),
      alias,
      where: n.where ?? rules.where,
      ifExists: n.ifExists ?? rules.ifExists,
      ifMissing: n.ifMissing ?? rules.ifMissing,
    });
  }
  return out;
}

/** Add one trailer where its rules say, or leave it out. */
function place(items: Item[], n: Item, repo: Repository | null, ctx: Context): void {
  const late = n.where === "after" || n.where === "end";
  const order = items.map((_, i) => i);
  if (late) order.reverse();
  const found = order.find((i) => sameKey(items[i]!, n));
  const add = (value: BStr, at: number): void => {
    items.splice(at, 0, { ...n, value });
  };
  const edge = late ? items.length : 0;
  if (found === undefined) {
    if (n.ifMissing === "add") add(computed(n, null, repo, ctx), edge);
    return;
  }
  const middle = n.where === "after" || n.where === "before";
  const at = middle ? (late ? found + 1 : found) : edge;
  const old = items[found]!;
  switch (n.ifExists) {
    case "doNothing":
      return;
    case "add":
      return add(computed(n, old, repo, ctx), at);
    case "replace": {
      const value = computed(n, old, repo, ctx);
      add(value, at);
      items.splice(items.indexOf(old), 1);
      return;
    }
    case "addIfDifferent": {
      const it = { ...n, value: computed(n, old, repo, ctx) };
      const rest = late ? items.slice(0, found + 1) : items.slice(found);
      if (!rest.some((x) => same(x, it))) add(it.value, at);
      return;
    }
    default: {
      const it = { ...n, value: computed(n, old, repo, ctx) };
      const neighbor = items[middle ? found : late ? items.length - 1 : 0]!;
      if (!same(neighbor, it)) add(it.value, at);
    }
  }
}

/** Value of a new trailer, from its command when it has one. */
function computed(n: Item, old: Item | null, repo: Repository | null, ctx: Context): BStr {
  const { alias } = n;
  if (!alias || (alias.command === null && alias.cmd === null)) return n.value;
  const arg = n.value !== "" ? n.value : (old?.value ?? "");
  const argv = alias.cmd !== null ? [alias.cmd, arg] : [alias.command!.replace("$ARG", () => arg)];
  const r = ctx.run(argv, { shell: true, cwd: repo?.workTree ?? ctx.cwd });
  if (r.status !== 0 || r.error) {
    ctx.error(`running trailer command '${argv[0]}' failed`);
    return "";
  }
  let s = "";
  for (const b of r.stdout) s += String.fromCharCode(b);
  return trimBytes(s);
}

/** Append `--trailer` arguments to a commit or tag message. */
export function addTrailers(repo: Repository, message: BStr, trailers: readonly BStr[]): BStr {
  const marks = trailers.length ? new TrailerConfig(repo.config, repo.ctx).separators + "=" : "";
  for (const t of trailers) {
    if (t !== "" && !marks.includes(t[0]!)) continue;
    const detail = t === "" ? "empty --trailer argument" : `invalid trailer '${t}': missing key before separator`;
    throw new GitError("INVALID_ARGUMENT", "unable to pass trailers to --trailers", { detail });
  }
  return trailers.length ? editTrailers(repo, repo.ctx, message, { add: trailers.map((text) => ({ text })), divider: false }) : message;
}

export function badTrailerOption(name: string, v: BStr): Error {
  return fatal(`unknown value '${v}' for --${name}`);
}
