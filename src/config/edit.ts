import type { Context } from "../context.js";
import type { BStr } from "../util/bytes.js";
import { fatal, GitError } from "../util/errors.js";
import { readText } from "../util/fsutil.js";
import { LockFile } from "../util/lock.js";
import { ConfigSyntaxError, parseConfig, splitKey } from "./config.js";

/** Changing configuration files while leaving everything else in them alone. */

interface SectionSpan {
  kind: "section";
  section: BStr;
  subsection: BStr | null;
  /** The old "[a.b]" spelling, whose subsection ignores case. */
  dotted: boolean;
  start: number;
  end: number;
}
interface EntrySpan {
  kind: "entry";
  name: BStr;
  value: BStr | null;
  start: number;
  /** End of the value, before any trailing newline. */
  end: number;
}
interface CommentSpan {
  kind: "comment";
  start: number;
  end: number;
}
type Span = SectionSpan | EntrySpan | CommentSpan;

const NAME = /[A-Za-z0-9-]/;

/** Every section header, setting and comment with its place in the text. */
function scan(src: BStr): Span[] {
  // Values come from the real parser, so both agree on what is valid.
  const values = parseConfig(src);
  const out: Span[] = [];
  let nth = 0;
  let i = src.startsWith("\xef\xbb\xbf") ? 3 : 0;
  while (i < src.length) {
    const c = src[i]!;
    if (c === "#" || c === ";") {
      const start = i;
      while (i < src.length && src[i] !== "\n") i++;
      out.push({ kind: "comment", start, end: i });
    } else if (c === "[") {
      const start = i++;
      let name = "";
      while (/[A-Za-z0-9.-]/.test(src[i] ?? "")) name += src[i++];
      let sub: BStr | null = null;
      let dotted = false;
      while (src[i] === " " || src[i] === "\t") i++;
      if (src[i] === '"') {
        sub = "";
        for (i++; src[i] !== '"'; i++) {
          if (src[i] === "\\") i++;
          sub += src[i];
        }
        i++;
      } else if (name.includes(".")) {
        dotted = true;
        sub = name.slice(name.indexOf(".") + 1).toLowerCase();
        name = name.slice(0, name.indexOf("."));
      }
      i = src.indexOf("]", i) + 1;
      out.push({ kind: "section", section: name.toLowerCase(), subsection: sub, dotted, start, end: i });
    } else if (NAME.test(c)) {
      const start = i;
      let name = "";
      while (NAME.test(src[i] ?? "")) name += src[i++];
      while (src[i] === " " || src[i] === "\t") i++;
      let end = i;
      if (src[i] === "=") {
        i++;
        let quoted = false;
        end = i;
        for (; i < src.length; i++) {
          const d = src[i]!;
          if (d === "\\") {
            if (src[i + 1] === "\r" && src[i + 2] === "\n") i++;
            i++;
            end = i + 1;
            continue;
          }
          if (d === '"') quoted = !quoted;
          if (!quoted && (d === "#" || d === ";")) break;
          if (d === "\n") break;
          end = i + 1;
        }
        // A trailing comment on the line goes with the setting.
        while (i < src.length && src[i] !== "\n") i++;
        end = i;
      } else {
        while (i < src.length && src[i] !== "\n" && src[i] !== "#" && src[i] !== ";") i++;
        while (i < src.length && src[i] !== "\n") i++;
        end = i;
      }
      const v = values[nth++];
      out.push({ kind: "entry", name: name.toLowerCase(), value: v ? v.value : null, start, end });
    } else i++;
  }
  return out;
}

/** The text after "=" for a value, quoted where the reader would otherwise lose something. */
export function quoteValue(v: BStr): BStr {
  let out = "";
  for (const c of v) {
    if (c === "\n") out += "\\n";
    else if (c === "\t") out += "\\t";
    else if (c === '"' || c === "\\") out += "\\" + c;
    else out += c;
  }
  const q = v.startsWith(" ") || v.endsWith(" ") || /[;#\r]/.test(v);
  return q ? `"${out}"` : out;
}
export function sectionHeader(section: BStr, subsection: BStr | null): BStr {
  if (subsection === null) return `[${section}]\n`;
  return `[${section} "${subsection.replace(/(["\\])/g, "\\$1")}"]\n`;
}

export type ValueTest = (value: BStr | null) => boolean;
export interface EditOptions {
  /** Only settings whose value passes. */
  match?: ValueTest;
  /** Change every match instead of refusing when there are several. */
  all?: boolean;
  /** Always add a new line. */
  append?: boolean;
  /** Written after the value; must already start with a space, tab or #. */
  comment?: BStr | null;
}
export type EditResult = { text: BStr; status: "ok" | "missing" | "multiple" };

/** Set (value) or remove (null) a setting in the text of a configuration file. */
export function editConfig(src: BStr, key: BStr, value: BStr | null, o: EditOptions = {}): EditResult {
  const { section, subsection, name } = splitKey(key);
  const sec = section.toLowerCase();
  const nm = name.toLowerCase();
  const spans = scan(src);
  let inside = false;
  const hits: number[] = [];
  /** Where a new line would go: after the last thing in the last matching section. */
  let tail = -1;
  spans.forEach((s, i) => {
    if (s.kind === "section") {
      inside = s.section === sec && (s.dotted ? s.subsection === (subsection?.toLowerCase() ?? null) : s.subsection === subsection);
      if (inside) tail = i;
    } else if (inside && s.kind === "entry") {
      tail = i;
      if (s.name === nm && !o.append && (!o.match || o.match(s.value))) hits.push(i);
    }
  });
  if (value === null && !hits.length) return { text: src, status: "missing" };
  if (hits.length > 1 && !o.all) return { text: src, status: "multiple" };
  const line = value === null ? null : `\t${name} = ${quoteValue(value)}${o.comment ?? ""}\n`;

  if (!hits.length) {
    if (tail < 0) {
      const gap = src === "" || src.endsWith("\n") ? "" : "\n";
      return { text: src + gap + sectionHeader(section, subsection) + line, status: "ok" };
    }
    let at = spans[tail]!.end;
    // The rest of the header or setting line stays before the new one.
    const nl = src.indexOf("\n", at);
    const rest = src.slice(at, nl < 0 ? src.length : nl);
    if (/^[ \t\r]*([#;].*)?$/.test(rest)) at = nl < 0 ? src.length : nl + 1;
    const head = src.slice(0, at);
    return { text: head + (head.endsWith("\n") ? "" : "\n") + line + src.slice(at), status: "ok" };
  }

  // Lines to drop, grown to whole lines; the new value takes the place of the last one.
  const drop = new Set(hits);
  if (value === null) dropEmptySections(spans, drop);
  let out = "";
  let from = 0;
  for (const i of [...drop].sort((a, b) => a - b)) {
    const s = spans[i]!;
    let a = s.start;
    while (a > from && (src[a - 1] === " " || src[a - 1] === "\t")) a--;
    let b = s.end;
    if (s.kind === "section") while (src[b] === " " || src[b] === "\t" || src[b] === "\r") b++;
    if (src[b] === "\n") b++;
    const lone = a === 0 || src[a - 1] === "\n";
    out += src.slice(from, a);
    if (line !== null && i === hits[hits.length - 1]) {
      if (!lone && !out.endsWith("\n")) out += "\n";
      out += line;
    } else if (!lone && out !== "" && !out.endsWith("\n")) out += "\n";
    from = b;
  }
  return { text: out + src.slice(from), status: "ok" };
}

/** Headers whose settings are all going away go too, unless a comment might belong to them. */
function dropEmptySections(spans: Span[], drop: Set<number>): void {
  for (const hit of [...drop]) {
    let from = hit;
    while (from >= 0 && spans[from]!.kind !== "section") from--;
    if (from < 0 || drop.has(from)) continue;
    if (spans[from - 1]?.kind === "comment") continue;
    let to = from + 1;
    let empty = true;
    for (; to < spans.length && spans[to]!.kind !== "section"; to++) if (!drop.has(to)) empty = false;
    if (empty) drop.add(from);
  }
}

/** Rename "[a "b"]" headers, or remove whole sections when `to` is null. Null result: nothing matched. */
export function renameSection(src: BStr, from: BStr, to: BStr | null): BStr | null {
  const dot = from.indexOf(".");
  const sec = (dot < 0 ? from : from.slice(0, dot)).toLowerCase();
  const sub = dot < 0 ? null : from.slice(dot + 1);
  const spans = scan(src);
  let out = "";
  let at = 0;
  let found = false;
  let cutting = false;
  for (const s of spans) {
    if (s.kind !== "section") continue;
    const hit = s.section === sec && (s.dotted ? s.subsection === (sub?.toLowerCase() ?? null) : s.subsection === sub);
    let a = s.start;
    while (a > at && (src[a - 1] === " " || src[a - 1] === "\t")) a--;
    if (cutting) at = a;
    cutting = false;
    if (!hit) continue;
    found = true;
    out += src.slice(at, a);
    at = s.end;
    if (to === null) cutting = true;
    else {
      const d = to.indexOf(".");
      out += sectionHeader(d < 0 ? to : to.slice(0, d), d < 0 ? null : to.slice(d + 1));
      // Settings may follow the header on its own line.
      while (src[at] === " " || src[at] === "\t") at++;
      if (src[at] === "\n") at++;
      else if (at < src.length) out += "\t";
    }
  }
  if (!found) return null;
  return cutting ? out : out + src.slice(at);
}

/** A configuration file on disk, changed under a lock. */
export class ConfigFile {
  constructor(
    private readonly ctx: Context,
    readonly path: BStr,
    /** Name used in messages. */
    readonly shown: BStr = path,
    private readonly mode?: number,
  ) {}

  private change<T>(f: (text: BStr) => { text: BStr | null; result: T }): T {
    const { fs } = this.ctx;
    const mode = fs.stat(this.path)?.mode;
    let lock: LockFile;
    try {
      lock = LockFile.take(this.ctx, this.path, { shown: this.shown, mode: this.mode });
    } catch (e) {
      throw new GitError("LOCKED", `could not lock config file ${this.shown}: ${String((e as { strerror?: string }).strerror ?? "File exists")}`, { exitCode: 255, cause: e });
    }
    try {
      const old = readText(this.ctx.fs, this.path);
      let r: { text: BStr | null; result: T };
      try {
        r = f(old ?? "");
      } catch (e) {
        if (e instanceof ConfigSyntaxError) throw new GitError("CONFIG_INVALID", `bad config line ${e.line} in file ${this.shown}`, { exitCode: 3 });
        throw e;
      }
      if (r.text === null || r.text === old) lock.rollback();
      else {
        lock.write(r.text);
        if (mode !== undefined && fs.stat(lock.lockPath)?.mode !== mode) fs.chmod(lock.lockPath, mode & 0o7777);
        lock.commit();
      }
      return r.result;
    } catch (e) {
      lock.rollback();
      throw e;
    }
  }
  /** Set or unset; the caller decides what "missing" and "multiple" mean. */
  edit(key: BStr, value: BStr | null, o: EditOptions = {}): EditResult["status"] {
    return this.change((t) => {
      const r = editConfig(t, key, value, o);
      return { text: r.status === "ok" ? r.text : null, result: r.status };
    });
  }
  set(key: BStr, value: BStr | null, o: EditOptions = {}): void {
    if (this.edit(key, value, o) === "multiple") throw fatal(`cannot overwrite multiple values with a single value`, "CONFIG_INVALID");
  }
  add(key: BStr, value: BStr): void {
    this.edit(key, value, { append: true });
  }
  unset(key: BStr): void {
    this.edit(key, null, { all: true });
  }
  renameSection(from: BStr, to: BStr | null): boolean {
    return this.change((t) => {
      const text = renameSection(t, from, to);
      return { text, result: text !== null };
    });
  }
}
