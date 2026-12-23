import type { FileSystem } from "../platform/types.js";
import type { BStr } from "../util/bytes.js";
import { parseColor } from "../util/color.js";
import { fatal, GitError } from "../util/errors.js";
import { readText } from "../util/fsutil.js";
import { dirname, isAbs, join } from "../util/paths.js";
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
  constructor(readonly line: number) {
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
      for (;;) {
        const d = src[i];
        if (d === undefined || d === "\n") throw bad();
        if (d === "]") {
          i++;
          break;
        }
        if (d === " " || d === "\t") {
          while (src[i] === " " || src[i] === "\t") i++;
          if (src[i] !== '"') throw bad();
          i++;
          let sub = "";
          for (;;) {
            let e = src[i++];
            if (e === undefined || e === "\n") throw bad();
            if (e === '"') break;
            if (e === "\\") {
              e = src[i++];
              if (e === undefined || e === "\n") throw bad();
            }
            sub += e;
          }
          if (src[i] !== "]") throw bad();
          i++;
          name = name.toLowerCase() + "." + sub;
          break;
        }
        if (!isNameChar(d) && d !== ".") throw bad();
        name += d.toLowerCase();
        i++;
      }
      base = name;
    } else if (/[A-Za-z]/.test(c)) {
      if (base === null) throw bad();
      let name = "";
      while (isNameChar(src[i])) name += src[i++];
      while (src[i] === " " || src[i] === "\t") i++;
      const at = line;
      const key = base + "." + name.toLowerCase();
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
          if (e === "\n") {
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
      out.push({ key, value: trim ? value.slice(0, value.length - trim) : value, line: at });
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
  if (first <= 0 || last === key.length - 1) return null;
  const section = key.slice(0, first);
  const name = key.slice(last + 1);
  if (!/^[A-Za-z0-9-]+$/.test(section) || !/^[A-Za-z][A-Za-z0-9-]*$/.test(name)) return null;
  if (key.includes("\n")) return null;
  return section.toLowerCase() + key.slice(first, last + 1) + name.toLowerCase();
}

// ---- values

export function parseBool(v: BStr | null): boolean | null {
  if (v === null) return true;
  const s = v.toLowerCase();
  if (s === "true" || s === "yes" || s === "on") return true;
  if (s === "false" || s === "no" || s === "off" || s === "") return false;
  const n = parseInteger(v);
  return typeof n === "number" ? n !== 0 : null;
}

export function parseInteger(v: BStr): number | "invalid unit" | "out of range" {
  const m = /^\s*([+-]?)(0[xX][0-9a-fA-F]+|0[0-7]*|[1-9]\d*)([kKmMgG]?)$/.exec(v);
  if (!m) return "invalid unit";
  const digits = m[2]!;
  const n = /^0[xX]/.test(digits) ? parseInt(digits, 16) : digits.length > 1 && digits[0] === "0" ? parseInt(digits, 8) : Number(digits);
  const mul = { "": 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3 }[m[3]!.toLowerCase()]!;
  const r = n * mul * (m[1] === "-" ? -1 : 1);
  return Math.abs(r) > 2 ** 63 ? "out of range" : r;
}

export interface ConfigEnvironment {
  fs: FileSystem;
  home: () => BStr | null;
  homeOf: (user: BStr) => BStr | null;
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

export class Config {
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
    const e = this.entry(key);
    if (!e) return fallback;
    const v = parseBool(e.value);
    if (v === null) throw fatal(`bad boolean config value '${e.value}' for '${key}'`, "CONFIG_INVALID");
    return v;
  }

  int(key: BStr): number | null;
  int(key: BStr, fallback: number): number;
  int(key: BStr, fallback: number | null = null): number | null {
    const e = this.entry(key);
    if (!e) return fallback;
    return entryInt(e);
  }

  /** A number, or a boolean word. */
  boolOrInt(key: BStr): number | boolean | null {
    const e = this.entry(key);
    if (!e) return null;
    if (e.value !== null && e.value !== "") {
      const n = parseInteger(e.value);
      if (typeof n === "number") return n;
    }
    return this.bool(key);
  }

  path(key: BStr, env: ConfigEnvironment): BStr | null {
    const v = this.get(key);
    if (v === null) return null;
    if (v.startsWith(":(optional)")) {
      const p = expandUser(v.slice(11), env);
      return env.fs.stat(p) ? p : null;
    }
    return expandUser(v, env);
  }

  color(key: BStr, fallback: BStr): BStr {
    const v = this.get(key);
    if (v === null) return fallback;
    const c = parseColor(v);
    if (c === null) throw fatal(`invalid color value: ${v}`, "CONFIG_INVALID");
    return c;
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
    const text = readText(env.fs, src.path);
    if (text === null) return false;
    this.loadText(text, src, "file", env, inc, depth);
    return true;
  }

  loadText(text: BStr, src: ConfigSource, origin: ConfigOrigin, env: ConfigEnvironment, inc: IncludeContext | null, depth = 0): void {
    let raw: RawEntry[];
    try {
      raw = parseConfig(text);
    } catch (e) {
      if (!(e instanceof ConfigSyntaxError)) throw e;
      const what = origin === "file" ? `file ${src.shown}` : origin === "blob" ? `blob ${src.shown}` : origin === "standard input" ? "standard input" : `${origin} ${src.shown}`;
      throw fatal(`bad config line ${e.line} in ${what}`, "CONFIG_INVALID");
    }
    for (const r of raw) {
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
    if (r.value === null) throw fatal(`missing value for '${r.key}'`, "CONFIG_INVALID");
    let path = expandUser(r.value, env);
    let shown = path;
    if (!isAbs(path)) {
      if (origin !== "file") throw fatal("relative config includes must come from files", "CONFIG_INVALID");
      shown = join(dirname(src.shown), path);
      path = join(dirname(src.path), path);
    }
    if (depth + 1 > 10) {
      throw fatal(`exceeded maximum include depth (10) while including\n\t${shown}\nfrom\n\t${src.shown}\nThis might be due to circular includes.`, "CONFIG_INVALID");
    }
    this.loadFile({ scope: src.scope, path, shown }, env, inc, depth + 1);
  }

  private condition(cond: BStr, src: ConfigSource, origin: ConfigOrigin, env: ConfigEnvironment, inc: IncludeContext): boolean {
    let m = /^gitdir(\/i)?:([^]*)$/.exec(cond);
    if (m) {
      if (!inc.gitDir) return false;
      let pat = expandUser(m[2]!, env);
      let prefixLen = 0;
      if (pat.startsWith("./") || pat === ".") {
        if (origin !== "file") throw fatal("relative config include conditionals must come from files", "CONFIG_INVALID");
        let dir: BStr;
        try {
          dir = dirname(env.fs.realpath(src.path));
        } catch {
          return false;
        }
        pat = dir + pat.slice(1);
        prefixLen = dir.length;
      } else if (!isAbs(pat)) {
        pat = "**/" + pat;
      }
      if (pat.endsWith("/")) pat += "**";
      const icase = !!m[1];
      const test = (dir: BStr): boolean => {
        if (prefixLen > 0) {
          const a = dir.slice(0, prefixLen);
          const b = pat.slice(0, prefixLen);
          if (icase ? a.toLowerCase() !== b.toLowerCase() : a !== b) return false;
        }
        return wildmatch(pat.slice(prefixLen), dir.slice(prefixLen), { pathname: true, ignoreCase: icase });
      };
      let real = inc.gitDir;
      try {
        real = env.fs.realpath(inc.gitDir);
      } catch {
        // compare as given
      }
      return test(real) || test(inc.gitDir);
    }
    m = /^onbranch:([^]*)$/.exec(cond);
    if (m) {
      const b = inc.branch?.() ?? null;
      if (b === null) return false;
      let pat = m[1]!;
      if (pat.endsWith("/")) pat += "**";
      return wildmatch(pat, b, { pathname: true });
    }
    m = /^hasconfig:remote\.\*\.url:([^]*)$/.exec(cond);
    if (m) {
      const pat = m[1]!;
      return this.remoteUrls(env).some((u) => wildmatch(pat, u, { pathname: true }));
    }
    return false;
  }

  /** Set by the loader so that hasconfig: can see URLs from files not read yet. */
  remoteUrlSource: (() => BStr[]) | null = null;
  private remoteUrls(_env: ConfigEnvironment): BStr[] {
    if (this.remoteUrlSource) return this.remoteUrlSource();
    return this.entries.filter((e) => /^remote\..*\.url$/s.test(e.key) && e.value !== null).map((e) => e.value!);
  }

  /** Values given with `git -c` and GIT_CONFIG_COUNT. With `inc`, files they include are read too. */
  loadCommandLine(vars: Record<string, BStr>, env: ConfigEnvironment | null = null, inc: IncludeContext | null = null): void {
    const add = (key0: BStr, value: BStr | null): void => {
      const key = canonicalKey(key0);
      if (key === null) {
        if (!key0.includes(".")) throw new GitError("CONFIG_INVALID", `key does not contain a section: ${key0}`);
        throw new GitError("CONFIG_INVALID", `invalid key: ${key0}`);
      }
      this.add({ key, value, scope: "command", origin: "command line", file: "", line: -1 });
      if (env && inc) this.maybeInclude({ key, value, line: -1 }, { scope: "command", path: "", shown: "" }, "command line", env, inc, 0);
    };
    const count = vars["GIT_CONFIG_COUNT"];
    if (count !== undefined && count !== "") {
      if (!/^\d+$/.test(count)) throw new GitError("CONFIG_INVALID", "bogus count in GIT_CONFIG_COUNT");
      const n = Number(count);
      if (n > 0x7fffffff) throw new GitError("CONFIG_INVALID", "too many entries in GIT_CONFIG_COUNT");
      for (let i = 0; i < n; i++) {
        const k = vars[`GIT_CONFIG_KEY_${i}`];
        const v = vars[`GIT_CONFIG_VALUE_${i}`];
        if (k === undefined) throw new GitError("CONFIG_INVALID", `missing config key GIT_CONFIG_KEY_${i}`);
        if (v === undefined) throw new GitError("CONFIG_INVALID", `missing config value GIT_CONFIG_VALUE_${i}`);
        add(k, v);
      }
    }
    const params = vars["GIT_CONFIG_PARAMETERS"];
    if (params) for (const [k, v] of parseConfigParameters(params)) add(k, v);
  }
}

/** GIT_CONFIG_PARAMETERS: 'key'='value' pairs, or the older 'key=value'. */
export function parseConfigParameters(s: BStr): [BStr, BStr | null][] {
  const bad = (): GitError => new GitError("CONFIG_INVALID", "bogus format in GIT_CONFIG_PARAMETERS");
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

export function missingValue(e: ConfigEntry): GitError {
  const at = e.origin === "command line" ? "unable to parse command-line config" : `bad config variable '${e.key}' in file '${e.file}' at line ${e.line}`;
  return new GitError("CONFIG_INVALID", `missing value for '${e.key}'\nfatal: ${at}`);
}

/** Ends the command because of a bad setting; the caller has printed what is wrong with it. */
export function badVariable(e: ConfigEntry): GitError {
  return new GitError("CONFIG_INVALID", e.origin === "command line" ? `unable to parse '${e.key}' from command-line config` : `bad config variable '${e.key}' in file '${e.file}' at line ${e.line}`);
}

export function entryInt(e: ConfigEntry): number {
  const n = e.value === null ? "invalid unit" : parseInteger(e.value);
  if (typeof n === "string") {
    const src = e.origin === "command line" ? "" : where(e);
    throw fatal(`bad numeric config value '${e.value ?? ""}' for '${e.key}'${src}: ${n}`, "CONFIG_INVALID");
  }
  return n;
}
