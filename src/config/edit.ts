import type { Context } from "../context.js";
import { bin, type BStr } from "../util/bytes.js";
import { followLinks } from "../util/fsutil.js";
import { fatal, GitError, isErrno, isMissing, strerror } from "../util/errors.js";
import { LockFile } from "../util/lock.js";
import { type Config, ConfigSyntaxError, parseConfig, splitKey } from "./config.js";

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

/** A comment as it goes behind a value, given what the user typed. */
export function commentText(c: BStr | null): BStr | null {
  if (c === null) return null;
  if (c.includes("\n")) throw fatal(`no multi-line comment allowed: '${c}'`, "INVALID_ARGUMENT");
  if (/^[ \t\r\v\f]+#/.test(c)) return c;
  return c.startsWith("#") ? ` ${c}` : ` # ${c}`;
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
  /** Keep quiet about it in traces, as "git config" does. */
  untraced?: boolean;
}
export type EditResult = { text: BStr; status: "ok" | "missing" | "multiple" };

/** Whether a new setting of this section may go below the header. The old spelling ignores case here. */
function isSection(s: SectionSpan, section: BStr, subsection: BStr | null): boolean {
  if (s.section !== section) return false;
  return s.dotted ? s.subsection === (subsection?.toLowerCase() ?? null) : s.subsection === subsection;
}

/**
 * Where the text after a header or setting starts. When an empty line with a carriage return
 * comes after a setting, git counts the return as part of the setting; so does this.
 */
function endOf(src: BStr, s: Span): number {
  if (s.kind === "section") return pastLineEnd(src, s.end);
  const at = src[s.end] === "\n" ? s.end + 1 : s.end;
  return src.startsWith("\r\n", at) ? at + 1 : at;
}
function pastLineEnd(src: BStr, at: number): number {
  if (src[at] === "\n") return at + 1;
  return src[at] === "\r" && src[at + 1] === "\n" ? at + 2 : at;
}

/** Set (value) or remove (null) a setting in the text of a configuration file. */
export function editConfig(src: BStr, key: BStr, value: BStr | null, o: EditOptions = {}): EditResult {
  const { section, subsection, name } = splitKey(key);
  const spans = scan(src);
  let header: SectionSpan | null = null;
  const hits: number[] = [];
  /** Where a new line would go: after the last thing in the last matching section. */
  let tail = -1;
  const sec = section.toLowerCase();
  const matching = spans.map((s, i) => {
    if (s.kind === "section") header = s;
    const inside = header !== null && isSection(header, sec, subsection);
    if (inside && s.kind !== "comment") tail = i;
    if (s.kind === "entry" && header?.section === sec && header.subsection === subsection && s.name === name.toLowerCase()) {
      if (!o.append && (!o.match || o.match(s.value))) hits.push(i);
    }
    return inside;
  });
  if (value === null && !hits.length) return { text: src, status: "missing" };
  if (hits.length > 1 && !o.all) return { text: src, status: "multiple" };
  const line = value === null ? null : `\t${name} = ${quoteValue(value)}${o.comment ?? ""}\n`;

  if (!hits.length) {
    let at = tail < 0 ? src.length : endOf(src, spans[tail]!);
    if (src[at - 1] === "\r") at = pastLineEnd(src, at);
    const head = src.slice(0, at);
    const gap = head === "" || head.endsWith("\n") ? "" : "\n";
    return { text: head + gap + (tail < 0 ? sectionHeader(section, subsection) : "") + line + src.slice(at), status: "ok" };
  }

  let out = "";
  let from = 0;
  const copyTo = (at: number): void => {
    if (at <= from) return;
    out += src.slice(from, at);
    if (!out.endsWith("\n")) out += "\n";
  };
  for (const i of hits) {
    const s = spans[i]!;
    const whole = value === null ? emptied(src, spans, matching, hits, i) : null;
    let a = s.start;
    if (whole) a = whole[0];
    else while (a > from && (src[a - 1] === " " || src[a - 1] === "\t")) a--;
    copyTo(a);
    if (line !== null && i === hits[hits.length - 1]) out += line;
    from = Math.max(from, whole ? whole[1] : endOf(src, s));
  }
  return { text: out + src.slice(from), status: "ok" };
}

/**
 * The part of the text to drop when a setting is the last one below its headers: these go too,
 * unless there is a comment that might belong to them.
 */
function emptied(src: BStr, spans: Span[], matching: boolean[], hits: number[], hit: number): [number, number] | null {
  let first = hit - 1;
  let headers = 0;
  for (; first >= 0; first--) {
    const s = spans[first]!;
    if (s.kind === "comment") return null;
    if (s.kind === "entry" || !matching[first]) break;
    headers++;
  }
  if (!headers) return null;
  let next = hit + 1;
  for (; next < spans.length; next++) {
    const s = spans[next]!;
    if (s.kind === "comment") return null;
    if (s.kind === "entry" ? !hits.includes(next) : !matching[next]) break;
  }
  if (spans[next]?.kind === "entry") return null;
  const before = spans[first];
  return [!before ? 0 : before.kind === "section" ? before.end : endOf(src, before), spans[next]?.start ?? src.length];
}

/** The name in a header that starts at `i`, as "a.b", and where the header ends. Null when it has no end. */
function headerAt(line: BStr, i: number): { name: BStr; end: number } | null {
  let name = "";
  let quoted = false;
  for (i++; i < line.length; i++) {
    const c = line[i]!;
    if (c === '"') quoted = !quoted;
    else if (c === "\\" && quoted) name += line[++i] ?? "";
    else if (c === "]" && !quoted) return { name, end: i + 1 };
    else if ((c === " " || c === "\t") && !quoted) {
      if (!name.includes(".")) name += ".";
    } else name += c;
  }
  return null;
}

const LONGEST_LINE = 512 * 1024;

/**
 * Rename "[a "b"]" headers, or remove whole sections when `to` is null. Works line by line,
 * so broken files can be mended. With `copy`, the sections stay and each is followed by one of
 * the new name. Null result: nothing matched.
 */
export function renameSection(src: BStr, from: BStr, to: BStr | null, shown = "", copy = false): BStr | null {
  let out = "";
  let twin = "";
  let found = false;
  let cutting = false;
  let no = 0;
  for (const line of src.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    no++;
    if (line.length >= LONGEST_LINE) throw new GitError("CONFIG_INVALID", `refusing to work with overly long line in '${shown}' on line ${no}`, { exitCode: 255 });
    const at = line.search(/[^ \t\n\v\f\r]/);
    if (line[at] !== "[") {
      if (!cutting) out += line;
      if (twin !== "") twin += line;
      continue;
    }
    if (twin !== "") out += (out.endsWith("\n") ? "" : "\n") + twin;
    twin = "";
    const h = headerAt(line, at);
    if (h?.name !== from) {
      cutting = false;
      out += line;
      continue;
    }
    found = true;
    cutting = to === null;
    if (to === null) continue;
    const d = to.indexOf(".");
    let header = sectionHeader(d < 0 ? to : to.slice(0, d), d < 0 ? null : to.slice(d + 1));
    // Settings may follow the header on its own line.
    const rest = line.slice(h.end).replace(/^[ \t\n\v\f\r]+/, "");
    if (rest !== "") header += "\t" + rest;
    if (copy) {
      twin = header;
      out += line;
    } else out += header;
  }
  if (twin !== "") out += (out.endsWith("\n") ? "" : "\n") + twin;
  return found ? out : null;
}

/** Statuses `git config` ends with when a file cannot be changed. */
const CANNOT_LOCK = 255;
const INVALID_FILE = 3;
const CANNOT_WRITE = 4;

const LOCK_TIMEOUT = 1000;

export interface ConfigFileOptions {
  /** Settings that say how long to wait for the lock. */
  config?: () => Config;
}

/** A configuration file on disk, changed under a lock. */
export class ConfigFile {
  constructor(
    private readonly ctx: Context,
    readonly path: BStr,
    /** Name used in messages. */
    readonly shown: BStr = path,
    private readonly o: ConfigFileOptions = {},
  ) {}

  /** The file itself, when the path is a symbolic link to it. */
  private target(): BStr {
    const path = followLinks(this.ctx.fs, this.path);
    if (path !== null) return path;
    throw this.unwritable({ code: "ELOOP" });
  }
  private unwritable(why: unknown): GitError {
    return new GitError("CONFIG_INVALID", `file ${this.shown} unwritable: ${strerror(why)}`, { exitCode: CANNOT_WRITE });
  }

  /** Runs `f` on the text (null when there is no file) and stores what it returns; null leaves the file alone. */
  private change<T>(f: (text: BStr | null) => { text: BStr | null; result: T }): T {
    const { fs } = this.ctx;
    const path = this.target();
    const wait = this.o.config?.().int("core.configlocktimeout", LOCK_TIMEOUT) ?? LOCK_TIMEOUT;
    let lock: LockFile;
    try {
      lock = LockFile.take(this.ctx, path, { timeoutMs: wait < 0 ? Infinity : wait });
    } catch (e) {
      const { cause } = e as GitError;
      if (isErrno(cause, "ENOTDIR")) throw this.unwritable(cause);
      throw new GitError("LOCKED", `could not lock config file ${this.shown}: ${strerror(cause)}`, { exitCode: CANNOT_LOCK, cause: e });
    }
    try {
      let old: BStr | null;
      try {
        old = bin(fs.readFile(path));
      } catch (e) {
        if (!isMissing(e)) {
          this.ctx.warning(`unable to access '${this.shown}': ${strerror(e)}`);
          throw this.invalid();
        }
        old = null;
      }
      let r: { text: BStr | null; result: T };
      try {
        r = f(old);
      } catch (e) {
        if (!(e instanceof ConfigSyntaxError)) throw e;
        if (e.header === null) throw fatal(`bad config line ${e.line} in file ${this.shown}`, "CONFIG_INVALID");
        throw this.invalid(`invalid section name '${e.header}'`);
      }
      if (r.text === null || r.text === old) lock.rollback();
      else {
        if (path === "") throw new GitError("CONFIG_INVALID", `could not write config file : ${strerror({ code: "ENOTDIR" })}`, { exitCode: CANNOT_WRITE });
        const mode = fs.stat(path)?.mode;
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
  private invalid(detail?: string): GitError {
    return new GitError("CONFIG_INVALID", `invalid config file ${this.shown}`, { exitCode: INVALID_FILE, detail });
  }

  /** Set or unset; the caller decides what "missing" and "multiple" mean. */
  edit(key: BStr, value: BStr | null, o: EditOptions = {}): EditResult["status"] {
    if (value !== null && !o.append && !o.match && !o.untraced) this.ctx.trace.setting(key, value);
    const { fs } = this.ctx;
    if (fs.stat(this.path) && !fs.access(this.path, 2)) {
      throw new GitError("CONFIG_INVALID", `file ${this.shown} unwritable: ${strerror({ code: "EACCES" })}`, { exitCode: CANNOT_WRITE });
    }
    return this.change((t) => {
      const r = editConfig(t ?? "", key, value, o);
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
  renameSection(from: BStr, to: BStr | null, o: { copy?: boolean } = {}): boolean {
    return this.change((t) => {
      const text = renameSection(t ?? "", from, to, this.shown, o.copy);
      return { text: text ?? (t === null ? "" : null), result: text !== null };
    });
  }
}
