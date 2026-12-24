import type { FileSystem } from "../platform/types.js";
import { bin, type BStr } from "../util/bytes.js";
import { parseColor } from "../util/color.js";
import { fatal, GitError, isMissing, strerror } from "../util/errors.js";
import { dirname, isAbs, join, resolve } from "../util/paths.js";
import { shDequoteList } from "../util/quote.js";
import { wildmatch } from "../util/wildmatch.js";

export type ConfigScope = "unknown" | "system" | "global" | "local" | "worktree" | "command" | "submodule";
export type ConfigOrigin = "file" | "blob" | "command line" | "standard input" | "submodule-blob";

export interface ConfigEntry {
  /** Canonical name: section and variable lower-cased, subsection as written. */
  key: BStr;
  /** null for a bare variable, which means true. */
  value: BStr | null;
  scope: ConfigScope;
  origin: ConfigOrigin;
  /** File as shown to the user. */
  file: BStr;
  line: number;
}

export interface RawEntry {
  key: BStr;
  value: BStr | null;
  line: number;
}

/** Thrown for unreadable syntax; the caller knows what to call the source. */
export class ConfigSyntaxError extends Error {
  constructor(
    readonly line: number,
    /** The name as far as it was read, when a section header is wrong. */
    readonly header: BStr | null = null,
  ) {
    super(`bad config line ${line}`);
  }
}

/** Parse the text of a config file. `out` keeps what was read before a syntax error. */
export function parseConfig(src: BStr, out: RawEntry[] = []): RawEntry[] {
  let i = 0;
  let line = 1;
  const n = src.length;
  if (src.startsWith("\xef\xbb\xbf")) i = 3;
  let base: BStr | null = null;
  const bad = (): ConfigSyntaxError => new ConfigSyntaxError(line);
  const isNameChar = (c: string | undefined): boolean => c !== undefined && /[A-Za-z0-9-]/.test(c);
  while (i < n) {
    const c = src[i]!;
    if (c === "\n") {
      line++;
      i++;
    } else if (/[ \t\n\r]/.test(c)) {
      i++;
    } else if (c === "#" || c === ";") {
      while (i < n && src[i] !== "\n") i++;
    } else if (c === "[") {
      i++;
      let name = "";
      const badHeader = (): ConfigSyntaxError => {
        // The end of the file counts as a line end.
        if (i >= n && src[n - 1] !== "\n") line++;
        return new ConfigSyntaxError(line, name);
      };
      while (isNameChar(src[i]) || src[i] === ".") name += src[i++]!.toLowerCase();
      if (src[i] === " " || src[i] === "\t") {
        while (src[i] === " " || src[i] === "\t") i++;
        if (src[i] !== '"') throw badHeader();
        name += ".";
        for (i++; src[i] !== '"'; i++) {
          if (src[i] === "\\") i++;
          if (i >= n || src[i] === "\n") throw badHeader();
          name += src[i];
        }
        i++;
      }
      if (src[i] !== "]" || name === "") throw badHeader();
      i++;
      base = name;
    } else if (/[A-Za-z]/.test(c)) {
      let name = "";
      while (isNameChar(src[i])) name += src[i++];
      while (src[i] === " " || src[i] === "\t") i++;
      const at = line;
      const key = (base === null ? "" : base + ".") + name.toLowerCase();
      if (i >= n || src[i] === "\n" || (src[i] === "\r" && src[i + 1] === "\n")) {
        out.push({ key, value: null, line: at });
        continue;
      }
      if (src[i] !== "=") throw bad();
      i++;
      let value = "";
      let quoted = false;
      let trim = 0;
      let started = false;
      for (;;) {
        let d = src[i++];
        if (d === "\r" && src[i] === "\n") d = src[i++];
        if (d === undefined || d === "\n") {
          if (quoted) throw bad();
          if (d === "\n") line++;
          break;
        }
        if (!quoted && (d === "#" || d === ";")) {
          while (i < n && src[i] !== "\n") i++;
          continue;
        }
        if (!quoted && /[ \t\n\r]/.test(d)) {
          if (started) {
            value += d;
            trim++;
          }
          continue;
        }
        started = true;
        if (d === "\\") {
          let e = src[i++];
          if (e === "\r" && src[i] === "\n") e = src[i++];
          if (e === undefined || e === "\n") {
            line++;
            continue;
          }
          trim = 0;
          if (e === "t") value += "\t";
          else if (e === "b") value += "\b";
          else if (e === "n") value += "\n";
          else if (e === "\\" || e === '"') value += e;
          else throw bad();
          continue;
        }
        trim = 0;
        if (d === '"') {
          quoted = !quoted;
          continue;
        }
        value += d;
      }
      if (trim) value = value.slice(0, value.length - trim);
      const nul = value.indexOf("\0");
      out.push({ key, value: nul < 0 ? value : value.slice(0, nul), line: at });
    } else {
      throw bad();
    }
  }
  return out;
}

export function splitKey(key: BStr): { section: BStr; subsection: BStr | null; name: BStr } {
  const first = key.indexOf(".");
  const last = key.lastIndexOf(".");
  return {
    section: key.slice(0, first),
    subsection: first === last ? null : key.slice(first + 1, last),
    name: key.slice(last + 1),
  };
}

/** Lower-case the parts that ignore case. Null when it is not a variable name. */
export function canonicalKey(key: BStr): BStr | null {
  const first = key.indexOf(".");
  const last = key.lastIndexOf(".");
  if (last <= 0 || last === key.length - 1) return null;
  const section = key.slice(0, first);
  const name = key.slice(last + 1);
  if (!/^[A-Za-z0-9-]*$/.test(section) || !/^[A-Za-z][A-Za-z0-9-]*$/.test(name)) return null;
  if (key.includes("\n")) return null;
  return section.toLowerCase() + key.slice(first, last + 1) + name.toLowerCase();
}

/** What is wrong with a name that `canonicalKey` refuses. */
export function keyProblem(key: BStr): BStr {
  const last = key.lastIndexOf(".");
  if (last <= 0) return `key does not contain a section: ${key}`;
  if (last === key.length - 1) return `key does not contain variable name: ${key}`;
  return `invalid key${/^[A-Za-z0-9.-]*\.[^]*\n[^]*\./.test(key) ? " (newline)" : ""}: ${key}`;
}

// ---- values

export function parseBool(v: BStr | null): boolean | null {
  if (v === null) return true;
  const s = v.toLowerCase();
  if (s === "true" || s === "yes" || s === "on") return true;
  if (s === "false" || s === "no" || s === "off" || s === "") return false;
  const n = parseInteger(v);
  return typeof n === "number" && isInt32(n) ? n !== 0 : null;
}
/** A valid integer as plain digits, exact however large it is. */
export function integerText(v: BStr): string {
  const [, sign, digits, unit] = INTEGER.exec(v)!;
  const n = BigInt(/^0[0-7]/.test(digits!) ? `0o${digits!.slice(1)}` : digits!) * BigInt(UNITS[unit!.toLowerCase()]!);
  return String(sign === "-" ? -n : n);
}
export const isInt32 = (n: number): boolean => n >= -0x80000000 && n <= 0x7fffffff;

const INTEGER = /^[ \t\n\v\f\r]*([+-]?)(0[xX][0-9a-fA-F]+|0[0-7]*|[1-9]\d*)([kKmMgG]?)$/;
const UNITS: Record<string, number> = { "": 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3 };

export function parseInteger(v: BStr): number | "invalid unit" | "out of range" {
  const m = INTEGER.exec(v);
  if (!m) return "invalid unit";
  const digits = m[2]!;
  const n = /^0[xX]/.test(digits) ? parseInt(digits, 16) : digits.length > 1 && digits[0] === "0" ? parseInt(digits, 8) : Number(digits);
  const mul = UNITS[m[3]!.toLowerCase()]!;
  const r = n * mul * (m[1] === "-" ? -1 : 1);
  return Math.abs(r) > 2 ** 63 ? "out of range" : r;
}

export interface ConfigEnvironment {
  fs: FileSystem;
  home: () => BStr | null;
  homeOf: (user: BStr) => BStr | null;
  hostname: () => BStr;
  warning: (msg: BStr) => void;
}

/** Expand "~/", "~user/" and "%(prefix)/" at the start of a path. */
export function expandUser(p: BStr, env: ConfigEnvironment): BStr {
  if (p.startsWith("%(prefix)/")) return "/usr/" + p.slice(10);
  if (p[0] !== "~") return p;
  const slash = p.indexOf("/");
  const user = p.slice(1, slash < 0 ? undefined : slash);
  const rest = slash < 0 ? "" : p.slice(slash);
  const home = user === "" ? env.home() : env.homeOf(user);
  if (home === null) throw fatal(`failed to expand user dir in: '${p}'`);
  return home + rest;
}

export interface IncludeContext {
  /** Absolute git directory, for gitdir: conditions. */
  gitDir?: BStr;
  /** The git directory by the path the user took to it, when links make that another one. */
  gitDirAlias?: BStr | null;
  /** Top of the work tree, for worktree: conditions. */
  workTree?: BStr | null;
  /** Short name of the checked-out branch, for onbranch: conditions. */
  branch?: () => BStr | null;
}

export interface ConfigSource {
  scope: ConfigScope;
  /** Path to read. */
  path: BStr;
  /** Path to show in messages. */
  shown: BStr;
}

/** Whether a gitdir: or worktree: pattern fits a directory, by its real name or by an alias. */
function matchesPlace(pattern: BStr, places: (BStr | null | undefined)[], ignoreCase: boolean, src: ConfigSource, origin: ConfigOrigin, env: ConfigEnvironment): boolean {
  let pat = expandUser(pattern, env);
  // The directory of the file is taken literally, however many wildcards are in its name.
  let literal = 0;
  if (pat.startsWith("./") || pat === ".") {
    if (origin !== "file") throw fatal("relative config include conditionals must come from files", "CONFIG_INVALID");
    let dir: BStr;
    try {
      dir = dirname(env.fs.realpath(src.path));
    } catch {
      return false;
    }
    pat = dir + pat.slice(1);
    literal = dir.length;
  } else if (!isAbs(pat)) pat = "**/" + pat;
  if (pat.endsWith("/")) pat += "**";
  const same = (a: BStr, b: BStr): boolean => (ignoreCase ? a.toLowerCase() === b.toLowerCase() : a === b);
  const test = (dir: BStr): boolean =>
    same(dir.slice(0, literal), pat.slice(0, literal)) && wildmatch(pat.slice(literal), dir.slice(literal), { pathname: true, ignoreCase });
  for (const p of places) {
    if (!p) continue;
    if (test(p)) return true;
    try {
      if (test(env.fs.realpath(p))) return true;
    } catch {
      // compare as given
    }
  }
  return false;
}

const REMOTE_URL = /^remote\.[^]+\.url$/;

export class Config {
  /** Directory that relative paths in values start from; null for the current one. */
  base: BStr | null = null;
  readonly entries: ConfigEntry[] = [];
  private index: Map<BStr, ConfigEntry[]> | null = null;

  add(e: ConfigEntry): void {
    this.entries.push(e);
    if (this.index) {
      const l = this.index.get(e.key);
      if (l) l.push(e);
      else this.index.set(e.key, [e]);
    }
  }

  private map(): Map<BStr, ConfigEntry[]> {
    if (!this.index) {
      this.index = new Map();
      for (const e of this.entries) {
        const l = this.index.get(e.key);
        if (l) l.push(e);
        else this.index.set(e.key, [e]);
      }
    }
    return this.index;
  }

  static key(k: BStr): BStr {
    const c = canonicalKey(k);
    if (c === null) throw new GitError("CONFIG_INVALID", `invalid key: ${k}`);
    return c;
  }

  /** Last entry for a variable; `key` must already be in canonical form. */
  entry(key: BStr): ConfigEntry | null {
    const l = this.map().get(key);
    return l ? l[l.length - 1]! : null;
  }
  has(key: BStr): boolean {
    return this.map().has(key);
  }
  all(key: BStr): ConfigEntry[] {
    return this.map().get(key) ?? [];
  }

  get(key: BStr): BStr | null {
    const e = this.entry(key);
    if (!e) return null;
    if (e.value === null) throw missingValue(e);
    return e.value;
  }
  /** Every value in order. An empty value clears what came before, as for most list variables. */
  list(key: BStr, resetOnEmpty = false): BStr[] {
    let out: BStr[] = [];
    for (const e of this.all(key)) {
      if (e.value === null) throw missingValue(e);
      if (resetOnEmpty && e.value === "") out = [];
      else out.push(e.value);
    }
    return out;
  }

  bool(key: BStr): boolean | null;
  bool(key: BStr, fallback: boolean): boolean;
  bool(key: BStr, fallback: boolean | null = null): boolean | null {
    // Messages show the key as the caller writes it.
    const e = this.entry(key) ?? this.entry(key.toLowerCase());
    if (!e) return fallback;
    const v = parseBool(e.value);
    if (v === null) throw fatal(`bad boolean config value '${e.value}' for '${key}'`, "CONFIG_INVALID");
    return v;
  }

  int(key: BStr): number | null;
  int(key: BStr, fallback: number): number;
  int(key: BStr, fallback: number | null = null): number | null {
    const e = this.entry(key) ?? this.entry(key.toLowerCase());
    return e ? entryInt(e, undefined, key) : fallback;
  }

  /** A number that has no sign. */
  size(key: BStr): number | null {
    const e = this.entry(key);
    return e ? entrySize(e) : null;
  }

  /** A number, or a boolean word. */
  boolOrInt(key: BStr): number | boolean | null {
    const e = this.entry(key);
    if (!e) return null;
    if (e.value === null || e.value === "") return this.bool(key);
    const n = parseInteger(e.value);
    return typeof n === "number" ? n : (parseBool(e.value) ?? entryInt(e));
  }

  path(key: BStr, env: ConfigEnvironment): BStr | null {
    const v = this.get(key);
    if (v === null) return null;
    if (v.startsWith(":(optional)")) {
      const p = expandUser(v.slice(11), env);
      return env.fs.stat(this.base === null ? p : resolve(this.base, p)) ? p : null;
    }
    return expandUser(v, env);
  }

  color(key: BStr, fallback: BStr): BStr {
    const e = this.entry(key);
    if (!e) return fallback;
    return entryColor(e);
  }

  /** Distinct subsections of a section, in order of appearance. */
  subsections(section: BStr): BStr[] {
    const out = new Set<BStr>();
    const lead = section + ".";
    for (const e of this.entries) {
      if (!e.key.startsWith(lead)) continue;
      const last = e.key.lastIndexOf(".");
      if (last > lead.length - 1) out.add(e.key.slice(lead.length, last));
    }
    return [...out];
  }

  /** Read a file and what it includes. A missing file adds nothing and returns false. */
  loadFile(src: ConfigSource, env: ConfigEnvironment, inc: IncludeContext | null, depth = 0): boolean {
    let text: BStr;
    try {
      text = bin(env.fs.readFile(src.path));
    } catch (e) {
      if (isMissing(e)) return false;
      throw e;
    }
    this.loadText(text, src, "file", env, inc, depth);
    return true;
  }

  loadText(text: BStr, src: ConfigSource, origin: ConfigOrigin, env: ConfigEnvironment, inc: IncludeContext | null, depth = 0): void {
    const raw: RawEntry[] = [];
    try {
      parseConfig(text, raw);
    } catch (e) {
      if (!(e instanceof ConfigSyntaxError)) throw e;
      this.addAll(raw, src, origin, env, inc, depth);
      const what = origin === "file" ? `file ${src.shown}` : origin === "blob" ? `blob ${src.shown}` : origin === "standard input" ? "standard input" : `${origin} ${src.shown}`;
      throw fatal(`bad config line ${e.line} in ${what}`, "CONFIG_INVALID");
    }
    this.addAll(raw, src, origin, env, inc, depth);
  }

  private addAll(raw: readonly RawEntry[], src: ConfigSource, origin: ConfigOrigin, env: ConfigEnvironment, inc: IncludeContext | null, depth: number): void {
    for (const r of raw) {
      if (this.urlsAllowed === false && REMOTE_URL.test(r.key)) {
        throw fatal("remote URLs cannot be configured in file directly or indirectly included by includeIf.hasconfig:remote.*.url", "CONFIG_INVALID");
      }
      this.add({ ...r, scope: src.scope, origin, file: src.shown });
      if (inc) this.maybeInclude(r, src, origin, env, inc, depth);
    }
  }

  private maybeInclude(r: RawEntry, src: ConfigSource, origin: ConfigOrigin, env: ConfigEnvironment, inc: IncludeContext, depth: number): void {
    if (!r.key.startsWith("include")) return;
    if (r.key === "include.path") {
      // fall through to loading
    } else if (r.key.startsWith("includeif.") && r.key.endsWith(".path")) {
      if (!this.condition(r.key.slice(10, -5), src, origin, env, inc)) return;
    } else {
      return;
    }
    if (r.value === null) throw badLine({ ...r, scope: src.scope, origin, file: src.shown }, `missing value for '${r.key}'`);
    let path = expandUser(r.value, env);
    let shown = path;
    if (!isAbs(path)) {
      if (origin !== "file") throw badLine({ ...r, scope: src.scope, origin, file: src.shown }, "relative config includes must come from files");
      shown = join(dirname(src.shown), path);
      path = join(dirname(src.path), path);
    }
    if (depth + 1 > 10) {
      throw fatal(`exceeded maximum include depth (10) while including\n\t${shown}\nfrom\n\t${src.shown}\nThis might be due to circular includes.`, "CONFIG_INVALID");
    }
    const { urlsAllowed } = this;
    if (urlsAllowed !== null && r.key.startsWith("includeif.hasconfig:")) this.urlsAllowed = false;
    try {
      this.loadFile({ scope: src.scope, path, shown }, env, inc, depth + 1);
    } catch (e) {
      if (e instanceof GitError) throw e;
      env.warning(`unable to access '${shown}': ${strerror(e)}`);
      throw fatal(origin === "command line" ? "unable to parse command-line config" : `bad config line ${r.line} in ${origin} ${src.shown}`, "CONFIG_INVALID");
    }
    this.urlsAllowed = urlsAllowed;
  }

  private condition(cond: BStr, src: ConfigSource, origin: ConfigOrigin, env: ConfigEnvironment, inc: IncludeContext): boolean {
    let m = /^(gitdir|worktree)(\/i)?:([^]*)$/.exec(cond);
    if (m) {
      const at = m[1] === "gitdir" ? inc.gitDir : inc.workTree;
      if (!at) return false;
      return matchesPlace(m[3]!, [at, m[1] === "gitdir" ? inc.gitDirAlias : null], !!m[2], src, origin, env);
    }
    m = /^onbranch:([^]*)$/.exec(cond);
    if (m) {
      const b = inc.branch?.() ?? null;
      if (b === null) return false;
      let pat = m[1]!;
      if (pat.endsWith("/")) pat += "**";
      return wildmatch(pat, b, { pathname: true });
    }
    if (cond.startsWith("hostname:")) return wildmatch(cond.slice(9), env.hostname(), { pathname: true });
    m = /^hasconfig:remote\.\*\.url:([^]*)$/.exec(cond);
    if (m) {
      if (this.urlsAllowed !== null) return true;
      const pat = m[1]!;
      return this.remoteUrls().some((u) => wildmatch(pat, u, { pathname: true }));
    }
    return false;
  }

  /** Reads everything once more into another object, so that hasconfig: can see URLs from files not read yet. */
  reread: ((c: Config) => void) | null = null;
  private urls: BStr[] | null = null;
  private remoteUrls(): BStr[] {
    if (!this.urls) {
      let from: Config = this;
      if (this.reread) {
        from = new Config();
        from.urlsAllowed = true;
        this.reread(from);
      }
      this.urls = from.entries.filter((e) => REMOTE_URL.test(e.key) && e.value !== null).map((e) => e.value!);
    }
    return this.urls;
  }
  /** While only URLs are looked for: whether they may stand where we are. */
  private urlsAllowed: boolean | null = null;

  /** Values given with `git -c` and GIT_CONFIG_COUNT. With `inc`, files they include are read too. */
  loadCommandLine(vars: Record<string, BStr>, env: ConfigEnvironment | null = null, inc: IncludeContext | null = null): void {
    const add = (key0: BStr, value: BStr | null): void => {
      const key = canonicalKey(key0);
      if (key === null) throw envError(key0 === "" ? "empty config key" : keyProblem(key0));
      this.add({ key, value, scope: "command", origin: "command line", file: "", line: -1 });
      if (env && inc) this.maybeInclude({ key, value, line: -1 }, { scope: "command", path: "", shown: "" }, "command line", env, inc, 0);
    };
    const count = vars["GIT_CONFIG_COUNT"];
    if (count !== undefined && count !== "") {
      if (!/^\d+$/.test(count)) throw envError("bogus count in GIT_CONFIG_COUNT");
      const n = Number(count);
      if (n > 0x7fffffff) throw envError("too many entries in GIT_CONFIG_COUNT");
      for (let i = 0; i < n; i++) {
        const k = vars[`GIT_CONFIG_KEY_${i}`];
        const v = vars[`GIT_CONFIG_VALUE_${i}`];
        if (k === undefined) throw envError(`missing config key GIT_CONFIG_KEY_${i}`);
        if (v === undefined) throw envError(`missing config value GIT_CONFIG_VALUE_${i}`);
        add(k, v);
      }
    }
    const params = vars["GIT_CONFIG_PARAMETERS"];
    if (params) for (const [k, v] of parseConfigParameters(params)) add(k, v);
  }
}

const envError = (detail: string): GitError => new GitError("CONFIG_INVALID", "unable to parse command-line config", { detail });

/** GIT_CONFIG_PARAMETERS: 'key'='value' pairs, or the older 'key=value'. */
export function parseConfigParameters(s: BStr): [BStr, BStr | null][] {
  const bad = (): GitError => envError("bogus format in GIT_CONFIG_PARAMETERS");
  const out: [BStr, BStr | null][] = [];
  let i = 0;
  const word = (): BStr => {
    let w = "";
    if (s[i] !== "'") throw bad();
    for (;;) {
      const end = s.indexOf("'", i + 1);
      if (end < 0) throw bad();
      w += s.slice(i + 1, end);
      i = end + 1;
      if (s[i] === "\\" && s[i + 1] !== undefined && s[i + 2] === "'") {
        w += s[i + 1];
        i += 2;
        continue;
      }
      return w;
    }
  };
  while (i < s.length) {
    while (/[ \t\n\r]/.test(s[i] ?? "")) i++;
    if (i >= s.length) break;
    const k = word();
    if (s[i] === "=") {
      i++;
      if (i >= s.length || /[ \t\n\r]/.test(s[i]!)) out.push([k, null]);
      else out.push([k, word()]);
    } else {
      if (i < s.length && !/[ \t\n\r]/.test(s[i]!)) throw bad();
      const eq = k.indexOf("=");
      if (k === "" || eq === 0) throw envError(`bogus config parameter: ${k}`);
      out.push(eq < 0 ? [k, null] : [k.slice(0, eq), k.slice(eq + 1)]);
    }
  }
  return out;
}

export { shDequoteList };

export function where(e: ConfigEntry): string {
  switch (e.origin) {
    case "file": return ` in file ${e.file}`;
    case "blob": return ` in blob ${e.file}`;
    case "standard input": return " in standard input";
    case "submodule-blob": return ` in submodule-blob ${e.file}`;
    default: return "";
  }
}

/** Ends the command while files are still being read; `detail` says what is wrong with a setting. */
export function badLine(e: ConfigEntry, detail: string): GitError {
  const where = e.origin === "file" || e.origin === "blob" ? `${e.origin} ${e.file}` : e.origin;
  return new GitError("CONFIG_INVALID", e.origin === "command line" ? "unable to parse command-line config" : `bad config line ${e.line} in ${where}`, { detail });
}

/** Ends the command because of a bad setting; `detail` says what is wrong with it. `name` is for those who look it up by its written name. */
export function badVariable(e: ConfigEntry, detail?: string, name: string = e.key): GitError {
  const message = e.origin === "command line" ? `unable to parse '${name}' from command-line config` : `bad config variable '${name}' in file '${e.file}' at line ${e.line}`;
  return new GitError("CONFIG_INVALID", message, { detail });
}
export const missingValue = (e: ConfigEntry): GitError => badVariable(e, `missing value for '${e.key}'`);

export function entryColor(e: ConfigEntry): BStr {
  if (e.value === null) throw missingValue(e);
  const c = parseColor(e.value);
  if (c === null) throw badVariable(e, `invalid color value: ${e.value}`);
  return c;
}

export function entryInt(e: ConfigEntry, fits: (n: number) => boolean = () => true, shown = e.key): number {
  let n = e.value === null ? "invalid unit" : parseInteger(e.value);
  if (typeof n === "number" && !fits(n)) n = "out of range";
  if (typeof n === "string") throw badNumber(e, n, shown);
  return n;
}
export function entrySize(e: ConfigEntry): number {
  if (e.value?.includes("-")) throw badNumber(e, "invalid unit");
  return entryInt(e);
}
function badNumber(e: ConfigEntry, why: string, shown = e.key): GitError {
  const src = e.origin === "command line" ? "" : where(e);
  return fatal(`bad numeric config value '${e.value ?? ""}' for '${shown}'${src}: ${why}`, "CONFIG_INVALID");
}
