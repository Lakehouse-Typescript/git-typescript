import type { Invocation } from "../cli/command.js";
import { isCompletionRequest, isUsageRequest, Options, USAGE } from "../cli/options.js";
import { EditorError, runEditor } from "../commit/editor.js";
import { canonicalKey, Config, keyProblem, parseBool, type ConfigEntry, type ConfigScope, type IncludeContext } from "../config/config.js";
import { commentText, ConfigFile, type EditOptions } from "../config/edit.js";
import { normalizeUrl, urlSettings } from "../config/urlmatch.js";
import { showValue, storeValue, valueType, type ValueType } from "../config/values.js";
import { Revisions } from "../revision/parse.js";
import { identFor } from "../ident.js";
import { globalSources, protectedConfig } from "../setup.js";
import { bin, type BStr } from "../util/bytes.js";
import { autoColor, colorWhen, parseColor } from "../util/color.js";
import { ExitError, fatal, GitError, strerror } from "../util/errors.js";
import { readDirOrEmpty, writeText } from "../util/fsutil.js";
import { dirname, isAbs } from "../util/paths.js";
import { quotePath, shQuotePretty } from "../util/quote.js";
import { posixRegExp } from "../util/regex.js";

const LIST = "git config list [<file-option>] [<display-option>] [--includes]";
const GET =
  "git config get [<file-option>] [<display-option>] [--includes] [--all] [--regexp] [--value=<pattern>] [--fixed-value] [--default=<default>] [--url=<url>] <name>";
const GET_ALONE =
  "git config get [<file-option>] [<display-option>] [--includes] [--all] [--regexp=<regexp>] [--value=<pattern>] [--fixed-value] [--default=<default>] <name>";
const SET = "git config set [<file-option>] [--type=<type>] [--all] [--value=<pattern>] [--fixed-value] <name> <value>";
const UNSET = "git config unset [<file-option>] [--all] [--value=<pattern>] [--fixed-value] <name>";
const RENAME = "git config rename-section [<file-option>] <old-name> <new-name>";
const REMOVE = "git config remove-section [<file-option>] <name>";
const EDIT = "git config edit [<file-option>]";
const COLORBOOL = "git config [<file-option>] --get-colorbool <name> [<stdout-is-tty>]";

/** Exit statuses scripts rely on. */
const INVALID_KEY = 1;
const NO_SECTION_OR_NAME = 2;
const NOTHING_SET = 5;
const INVALID_PATTERN = 6;

/** Which files to read or change, as chosen by options. */
interface Location {
  global: boolean;
  system: boolean;
  local: boolean;
  worktree: boolean;
  file: BStr | null;
  blob: BStr | null;
}

interface Display {
  nul: boolean;
  nameOnly: boolean;
  origin: boolean;
  scope: boolean;
  names: boolean | null;
  type: ValueType | null;
}

/** The files behind a location. */
type Source =
  | { kind: "all" }
  | { kind: "file"; scope: ConfigScope; path: BStr; shown: BStr }
  | { kind: "stdin" }
  | { kind: "blob"; name: BStr };

class Call {
  readonly at: Location = { global: false, system: false, local: false, worktree: false, file: null, blob: null };
  readonly show: Display = { nul: false, nameOnly: false, origin: false, scope: false, names: null, type: null };
  includes: boolean | null = null;
  /** What has been read so far. */
  config = new Config();

  constructor(
    readonly c: Invocation,
    readonly p: Options,
  ) {}

  locationOptions(): void {
    const { p, at } = this;
    p.group("Config file location");
    p.bool("global", "use global config file", (v) => (at.global = v));
    p.bool("system", "use system config file", (v) => (at.system = v));
    p.bool("local", "use repository config file", (v) => (at.local = v));
    p.bool("worktree", "use per-worktree config file", (v) => (at.worktree = v));
    p.str("f,file", "file", "use given config file", (v) => (at.file = v));
    p.str("blob", "blob-id", "read config from given blob object", (v) => (at.blob = v));
  }

  displayOptions(): void {
    const { p, show } = this;
    p.group("Display options");
    p.bool("z,null", "terminate values with NUL byte", (v) => (show.nul = v));
    p.bool("name-only", "show variable names only", (v) => (show.nameOnly = v));
    p.bool("show-origin", "show origin of config (file, standard input, blob, command line)", (v) => (show.origin = v));
    p.bool("show-scope", "show scope of config (worktree, local, global, system, command)", (v) => (show.scope = v));
    p.bool("show-names", "show config keys in addition to their values", (v) => (show.names = v));
    this.typeOptions();
  }

  typeOptions(): void {
    const { p, show } = this;
    const set = (t: ValueType): void => {
      if (show.type !== null && show.type !== t) throw p.fail("only one type at a time");
      show.type = t;
    };
    p.group("Type");
    p.str("t,type", "type", "value is given this type", (v) => {
      if (v === null) show.type = null;
      else set(valueType(v));
    });
    p.flag("bool", "value is \"true\" or \"false\"", () => set("bool"), { noNeg: true });
    p.flag("int", "value is decimal number", () => set("int"), { noNeg: true });
    p.flag("bool-or-int", "value is --bool or --int", () => set("bool-or-int"), { noNeg: true });
    p.flag("bool-or-str", "value is --bool or string", () => set("bool-or-str"), { noNeg: true });
    p.flag("path", "value is a path (file or directory name)", () => set("path"), { noNeg: true });
    p.flag("expiry-date", "value is an expiry date", () => set("expiry-date"), { noNeg: true });
  }

  includeOption(): void {
    this.p.bool("includes", "respect include directives on lookup", (v) => (this.includes = v));
  }

  wantArgs(args: readonly BStr[], min: number, max = min): void {
    if (args.length >= min && args.length <= max) return;
    throw this.p.fail(min === max ? `wrong number of arguments, should be ${min}` : `wrong number of arguments, should be from ${min} to ${max}`);
  }

  // ---- places

  private chosen: Source | null = null;
  source(): Source {
    return (this.chosen ??= this.choose());
  }

  private choose(): Source {
    const { at, c } = this;
    const { ctx } = c;
    const file = at.file ?? ctx.env["GIT_CONFIG"] ?? null;
    const chosen = [at.global, at.system, at.local, at.worktree, file !== null, at.blob !== null].filter((x) => x).length;
    if (chosen > 1) throw this.p.fail("only one config file at a time");
    const repo = c.maybeRepo;
    if (!repo) {
      const what = at.local ? "--local" : at.blob !== null ? "--blob" : at.worktree ? "--worktree" : null;
      if (what) throw fatal(`${what} can only be used inside a git repository`, "NOT_A_REPOSITORY");
    }
    if (file === "-") return { kind: "stdin" };
    if (at.global) {
      const list = globalSources(ctx, false);
      if (!list.length && ctx.env["GIT_CONFIG_GLOBAL"] === undefined) throw fatal("$HOME not set", "CONFIG_INVALID");
      const home = list[list.length - 1] ?? { path: ctx.cwd, shown: "" };
      const found = list.find((s) => s === home ? ctx.fs.stat(s.path) : ctx.fs.access(s.path, 4));
      const s = ctx.fs.stat(home.path) ? home : (found ?? home);
      return { kind: "file", scope: "global", path: s.path, shown: s.shown };
    }
    if (at.system) {
      const shown = ctx.env["GIT_CONFIG_SYSTEM"] ?? "/etc/gitconfig";
      return { kind: "file", scope: "system", path: ctx.abs(shown), shown };
    }
    if (at.worktree || at.local) {
      const r = c.repo;
      let path = r.configPath;
      let scope: ConfigScope = "local";
      if (at.worktree) {
        this.readAll();
        if (r.worktreeConfigEnabled) {
          scope = "worktree";
          path = r.gitDir + "/config.worktree";
        } else if (readDirOrEmpty(ctx.fs, r.commonDir + "/worktrees").length) {
          throw fatal(
            '--worktree cannot be used with multiple working trees unless the config\nextension worktreeConfig is enabled. Please read "CONFIGURATION FILE"\nsection in "git help worktree" for details',
            "CONFIG_INVALID",
          );
        }
      }
      return { kind: "file", scope, path, shown: r.show(path) };
    }
    if (file !== null) return { kind: "file", scope: "command", path: ctx.abs(file), shown: isAbs(file) ? file : c.prefix + file };
    if (at.blob !== null) return { kind: "blob", name: at.blob };
    return { kind: "all" };
  }

  /** Broken settings anywhere stop most actions. */
  readAll(): Config {
    return this.c.maybeRepo?.config ?? protectedConfig(this.c.ctx);
  }

  /** The settings to look at. `strict` is for listing, where a file must be there; `alone` leaves other files unread. */
  read(o: { strict?: boolean; alone?: boolean } = {}): Config {
    const { ctx, maybeRepo: repo } = this.c;
    const { strict = false } = o;
    const s = this.source();
    if (!o.alone) this.readAll();
    const includes = this.includes ?? s.kind !== "file";
    const inc: IncludeContext | null = includes ? (repo?.includeContext ?? {}) : null;
    if (s.kind === "all") return repo ? (includes ? repo.config : repo.loadConfig(false)) : protectedConfig(ctx, includes);
    const { config } = this;
    if (s.kind === "stdin") {
      const text = bin(ctx.stdin.readAll());
      const load = (c: Config): void => c.loadText(text, { scope: "command", path: "", shown: "" }, "standard input", ctx, inc);
      config.reread = load;
      load(config);
    } else if (s.kind === "blob") this.readBlob(config, s.name, inc, strict);
    else {
      let there = false;
      config.reread = (c) => void c.loadFile(s, ctx, inc);
      try {
        there = config.loadFile(s, ctx, inc);
        if (!there && strict) throw fatal(`unable to read config file '${s.shown}': No such file or directory`, "CONFIG_NOT_FOUND");
      } catch (e) {
        if (e instanceof GitError) throw e;
        ctx.warning(`unable to access '${s.shown}': ${strerror(e)}`);
        if (strict) throw fatal(`unable to read config file '${s.shown}': ${strerror(e)}`, "CONFIG_NOT_FOUND");
      }
    }
    return config;
  }

  private readBlob(config: Config, name: BStr, inc: IncludeContext | null, strict: boolean): void {
    const { ctx, repo } = this.c;
    const failed = (msg: string): void => {
      ctx.error(msg);
      if (strict) throw fatal("error processing config file(s)", "CONFIG_INVALID");
    };
    const oid = new Revisions(repo).find(name, { quiet: true })?.oid;
    if (!oid) return failed(`unable to resolve config blob '${name}'`);
    const o = repo.odb.tryRead(oid);
    if (!o) return failed(`unable to load config blob object '${name}'`);
    if (o.type !== "blob") return failed(`reference '${name}' does not point to a blob`);
    const load = (c: Config): void => c.loadText(bin(o.data), { scope: "command", path: name, shown: name }, "blob", ctx, inc);
    config.reread = load;
    try {
      load(config);
    } catch (e) {
      if (!(e instanceof GitError) || !e.message.startsWith("bad config line")) throw e;
      if (e.detail !== null) ctx.error(e.detail);
      failed(e.message);
    }
  }

  /** The one file that is to change. */
  target(): ConfigFile {
    const s = this.source();
    if (s.kind === "stdin") {
      if (!this.c.maybeRepo) throw fatal("not in a git directory", "NOT_A_REPOSITORY");
      throw fatal("writing to stdin is not supported", "UNSUPPORTED");
    }
    if (s.kind === "blob") throw fatal("writing config blobs is not supported", "UNSUPPORTED");
    if (s.kind === "all" && !this.c.maybeRepo) throw fatal("not in a git directory", "NOT_A_REPOSITORY");
    const { ctx } = this.c;
    if (s.kind === "file") return new ConfigFile(ctx, s.path, s.shown, { config: () => this.readAll() });
    return this.c.repo.configFile;
  }

  // ---- output

  value(e: ConfigEntry, type: ValueType | null): BStr | null {
    return showValue(this.c.ctx, e, type, this.c.maybeRepo?.workTree ?? this.c.ctx.cwd);
  }

  /** One setting as a line. `value` is null to leave it out. */
  line(e: ConfigEntry, names: boolean, sep: string, value: BStr | null): BStr {
    const { nul, origin, scope } = this.show;
    const end = nul ? "\0" : "\t";
    let out = "";
    if (scope) out += e.scope + end;
    if (origin) out += (e.origin === "command line" || e.origin === "standard input" ? `${e.origin}:` : `${e.origin}:${nul ? e.file : quotePath(e.file)}`) + end;
    if (names) out += e.key + (value === null ? "" : nul ? "\n" : sep);
    return out + (value ?? "") + (nul ? "\0" : "\n");
  }
}

const hasValue = (e: ConfigEntry, type: ValueType | null): boolean => e.value !== null || type !== null;

/** Entries of one variable, or of all whose name or value fits. */
interface Lookup {
  name: BStr;
  regexp: boolean;
  pattern: BStr | null;
  fixed: boolean;
  all: boolean;
  fallback: BStr | null;
  names: boolean;
  alone?: boolean;
}

function valueTest(call: Call, pattern: BStr | null, fixed: boolean): ((v: BStr | null) => boolean) | undefined {
  if (pattern === null) return undefined;
  if (fixed) return (v) => (v ?? "") === pattern;
  const not = pattern.startsWith("!");
  const re = compile(call, not ? pattern.slice(1) : pattern, "invalid pattern");
  return (v) => re.test(v ?? "") !== not;
}

function compile(call: Call, pattern: BStr, what: string): RegExp {
  try {
    return posixRegExp(pattern, { extended: true, multiline: false });
  } catch {
    call.c.ctx.error(`${what}: ${pattern}`);
    throw new ExitError(INVALID_PATTERN);
  }
}

/** Check a variable name and lower-case what ignores case; `status` is for a name without its parts. */
function keyOf(call: Call, key: BStr, status: number): BStr {
  const k = canonicalKey(key);
  if (k !== null) return k;
  call.c.ctx.error(keyProblem(key));
  const last = key.lastIndexOf(".");
  throw new ExitError(last <= 0 || last === key.length - 1 ? status : INVALID_KEY);
}

function lookup(call: Call, q: Lookup): number {
  const { ctx } = call.c;
  const { type, nameOnly } = call.show;
  call.source();
  if (!q.alone) call.readAll();
  const key = q.regexp ? null : keyOf(call, q.name, INVALID_KEY);
  const names = q.regexp ? compile(call, lowerPattern(q.name), "invalid key pattern") : null;
  const fits = valueTest(call, q.pattern, q.fixed);
  const lines: BStr[] = [];
  for (const e of call.read(q).entries) {
    if (names ? !names.test(e.key) : e.key !== key) continue;
    if (fits && !fits(e.value)) continue;
    const v = nameOnly ? null : call.value(e, type);
    if (v === null && !nameOnly) continue;
    lines.push(call.line(e, q.names, " ", nameOnly || (q.names && !hasValue(e, type)) ? null : v));
  }
  if (!lines.length && q.fallback !== null) {
    const e: ConfigEntry = { key: q.name, value: q.fallback, scope: "command", origin: "command line", file: "", line: -1 };
    let v: BStr | null;
    try {
      v = call.value(e, type);
    } catch (x) {
      if (!(x instanceof GitError) || x.detail === null) throw x;
      throw new GitError("CONFIG_INVALID", `failed to format default config value: ${q.fallback}`, { detail: x.detail });
    }
    if (v !== null) lines.push(call.line(e, q.names, " ", nameOnly ? null : v));
  }
  if (!lines.length) return 1;
  ctx.out(q.all ? lines.join("") : lines[lines.length - 1]!);
  return 0;
}

/** Section and variable name are compared in lower case; what may be a subsection stays. */
function lowerPattern(p: BStr): BStr {
  const first = p.indexOf(".");
  const last = p.lastIndexOf(".");
  if (first < 0) return p.toLowerCase();
  return p.slice(0, first).toLowerCase() + p.slice(first, last) + p.slice(last).toLowerCase();
}

function list(call: Call): number {
  const { c } = call;
  let config: Config;
  try {
    config = call.read({ strict: true });
  } catch (e) {
    showAll(call, call.config);
    throw e;
  }
  c.page();
  showAll(call, config);
  return 0;
}

function showAll(call: Call, config: Config): void {
  const { c, show } = call;
  for (const e of config.entries) {
    let v: BStr | null = null;
    if (!show.nameOnly && hasValue(e, show.type)) {
      try {
        v = call.value(e, show.type);
      } catch (x) {
        if (!(x instanceof GitError) || x.message.startsWith("failed to expand")) throw x;
        if (show.type === "path" && x.detail !== null) c.ctx.error(x.detail);
        continue;
      }
      if (v === null) continue;
    }
    c.ctx.out(call.line(e, true, "=", v));
  }
}

/** The settings in force for a URL: of a whole section, or of one variable. */
function urlMatch(call: Call, name: BStr, url: BStr): number {
  const { ctx } = call.c;
  const { show } = call;
  call.source();
  call.readAll();
  const n = normalizeUrl(url);
  if ("error" in n) throw fatal(n.error, "INVALID_ARGUMENT");
  const dot = name.indexOf(".");
  const section = (dot < 0 ? name : name.slice(0, dot)).toLowerCase();
  const one = dot < 0 ? null : name.slice(dot + 1).toLowerCase();
  const found = [...urlSettings(call.read(), section, url)].filter(([k]) => one === null || k === one).sort((a, b) => (a[0] < b[0] ? -1 : 1));
  if (!found.length) return 1;
  for (const [k, { entry }] of found) {
    const e = { ...entry, key: `${section}.${k}` };
    const names = one === null;
    let v: BStr | null = null;
    try {
      if (!show.nameOnly) v = call.value(e, show.type);
    } catch (x) {
      if (!(x instanceof GitError) || x.detail === null) throw x;
      ctx.error(x.detail);
    }
    if (v === null && !show.nameOnly) continue;
    ctx.out(call.line(e, names, " ", show.nameOnly || (names && !hasValue(e, show.type)) ? null : v));
  }
  return 0;
}

interface Change extends Omit<EditOptions, "match"> {
  pattern: BStr | null;
  fixed: boolean;
  /** How to say what else to do when there are several values. */
  advice?: string;
}

function change(call: Call, name: BStr, value: BStr | null, o: Change): number {
  const { ctx } = call.c;
  const file = call.target();
  const stored = value === null ? null : storeValue(name, value, call.show.type);
  const key = keyOf(call, name, NO_SECTION_OR_NAME);
  call.readAll();
  let status: string;
  try {
    // Without a file there is nothing to compare with the pattern.
    const match = ctx.fs.stat(file.path) ? valueTest(call, o.pattern, o.fixed) : undefined;
    status = file.edit(name, stored, { ...o, match });
  } catch (e) {
    return editFailure(call, e);
  }
  if (status === "missing") return NOTHING_SET;
  if (status === "multiple") {
    ctx.warning(`${key} has multiple values`);
    if (value !== null) ctx.error(`cannot overwrite multiple values with a single value\n       Use ${o.advice} to change ${name}.`);
    return NOTHING_SET;
  }
  return 0;
}

function editFailure(call: Call, e: unknown): number {
  const { ctx } = call.c;
  if (!(e instanceof GitError) || e.exitCode === 128) throw e;
  if (e.detail !== null) ctx.error(e.detail);
  ctx.error(e.message);
  return e.exitCode;
}

function rename(call: Call, from: BStr, to: BStr | null): number {
  const { ctx } = call.c;
  const file = call.target();
  if (to !== null && !/^[A-Za-z0-9-]*(\.[^]*)?$/.test(to) || to === "") {
    ctx.error(`invalid section name: ${to}`);
    return 255;
  }
  call.readAll();
  let found: boolean;
  try {
    found = file.renameSection(from, to);
  } catch (e) {
    if (e instanceof GitError && e.code === "LOCKED") {
      ctx.error(`could not lock config file ${file.shown}`);
      return 255;
    }
    if (e instanceof GitError && e.code === "CONFIG_INVALID" && e.exitCode === 3) return 255;
    return editFailure(call, e);
  }
  if (!found) throw fatal(`no such section: ${from}`, "CONFIG_NOT_FOUND");
  return 0;
}

async function edit(call: Call): Promise<number> {
  const { c } = call;
  const { ctx } = c;
  const s = call.source();
  if (s.kind === "all" && !c.maybeRepo) throw fatal("not in a git directory", "NOT_A_REPOSITORY");
  if (s.kind === "stdin") throw fatal(c.maybeRepo ? "editing stdin is not supported" : "not in a git directory", "UNSUPPORTED");
  if (s.kind === "blob") throw fatal("editing blobs is not supported", "UNSUPPORTED");
  call.readAll();
  const path = s.kind === "file" ? s.path : c.repo.configPath;
  if (!ctx.fs.stat(dirname(path))) throw fatal(`Invalid path '${dirname(path)}': No such file or directory`, "NOT_FOUND");
  if (call.at.global && !ctx.fs.stat(path)) {
    const u = ctx.platform.user();
    const { GIT_AUTHOR_NAME: _name, GIT_AUTHOR_EMAIL: _email, ...env } = ctx.env;
    const id = identFor(ctx.derive({ env }), new Config(), "author", { strict: false });
    try {
      writeText(ctx.fs, path, `# This is Git's per-user configuration file.\n[user]\n# Please adapt and uncomment the following lines:\n#\tname = ${u ? id.name : ""}\n#\temail = ${id.email}\n`);
    } catch (e) {
      throw fatal(`cannot create configuration file ${s.kind === "file" ? s.shown : path}: ${strerror(e)}`, "FATAL");
    }
  }
  try {
    await runEditor(c.maybeRepo ?? { ctx, config: protectedConfig(ctx), workTree: null }, path);
  } catch (e) {
    if (!(e instanceof EditorError)) throw e;
    ctx.error(e.message);
    return 255;
  }
  return 0;
}

// ---- subcommands

interface Pick {
  all: boolean;
  pattern: BStr | null;
  fixed: boolean;
}

function getCommand(call: Call): number {
  const { p, show } = call;
  const o: Pick & { regexp: boolean; url: BStr | null; fallback: BStr | null } = { all: false, pattern: null, fixed: false, regexp: false, url: null, fallback: null };
  call.locationOptions();
  p.group("Filter options");
  p.bool("all", "return all values for multi-valued config options", (v) => (o.all = v));
  p.bool("regexp", "interpret the name as a regular expression", (v) => (o.regexp = v));
  p.str("value", "pattern", "show config with values matching the pattern", (v) => (o.pattern = v));
  p.bool("fixed-value", "use string equality when comparing values to value pattern", (v) => (o.fixed = v));
  p.str("url", "URL", "show config matching the given URL", (v) => (o.url = v));
  call.displayOptions();
  p.group("Other");
  call.includeOption();
  p.str("default", "value", "use default value when missing entry", (v) => (o.fallback = v));
  const args = p.parse(call.c.args.slice(1), { stopAtNonOption: true });
  call.wantArgs(args, 1);
  if (o.fixed && o.pattern === null) throw fatal("--fixed-value only applies with 'value-pattern'", "USAGE");
  if (o.fallback !== null && (o.all || o.url !== null)) throw fatal("--default= cannot be used with --all or --url=", "USAGE");
  if (o.url !== null && (o.all || o.regexp || o.pattern !== null)) throw fatal("--url= cannot be used with --all, --regexp or --value", "USAGE");
  if (o.url === null && args[0] === "" && show.type === "color" && o.fallback !== null && !o.regexp) return getColor(call, "", o.fallback);
  call.c.page();
  if (o.url !== null) return urlMatch(call, args[0]!, o.url);
  return lookup(call, { ...o, name: args[0]!, names: show.names ?? false });
}

function listCommand(call: Call): number {
  const { p } = call;
  call.locationOptions();
  call.displayOptions();
  p.group("Other");
  call.includeOption();
  call.wantArgs(p.parse(call.c.args.slice(1)), 0);
  return list(call);
}

/** Where a name given as "section.name=value" ends; -1 for any other argument. */
const splitAt = (arg: BStr): number => (arg.includes(".") ? arg.indexOf("=", arg.lastIndexOf(".")) : -1);

/** `set` with one argument: perhaps "name=value" was meant. */
function missingValueFor(call: Call, arg: BStr): ExitError {
  const { ctx } = call.c;
  const at = splitAt(arg);
  const valid = canonicalKey(at < 0 ? arg : arg.slice(0, at)) !== null;
  ctx.error(`missing value to set to ${valid ? "the variable" : "a variable with an invalid name"} '${arg}'`);
  if (valid && at >= 0) ctx.hint(`did you mean:\n\n\tgit config set ${shQuotePretty(arg.slice(0, at))} ${shQuotePretty(arg.slice(at + 1))}`);
  return new ExitError(USAGE);
}

function setCommand(call: Call): number {
  const { p } = call;
  const o: Pick & { comment: BStr | null; append: boolean } = { all: false, pattern: null, fixed: false, comment: null, append: false };
  call.locationOptions();
  call.typeOptions();
  p.group("Filter");
  p.bool("all", "replace multi-valued config option with new value", (v) => (o.all = v));
  p.str("value", "pattern", "show config with values matching the pattern", (v) => (o.pattern = v));
  p.bool("fixed-value", "use string equality when comparing values to value pattern", (v) => (o.fixed = v));
  p.group("Other");
  p.str("comment", "value", "human-readable comment string (# will be prepended as needed)", (v) => (o.comment = v));
  p.bool("append", "add a new line without altering any existing values", (v) => (o.append = v));
  const args = p.parse(call.c.args.slice(1), { stopAtNonOption: true });
  if (args.length === 1) throw missingValueFor(call, args[0]!);
  call.wantArgs(args, 2);
  if (o.fixed && o.pattern === null) throw fatal("--fixed-value only applies with --value=<pattern>", "USAGE");
  if (o.append && o.pattern !== null) throw fatal("--append cannot be used with --value=<pattern>", "USAGE");
  return change(call, args[0]!, args[1]!, {
    ...o, comment: commentText(o.comment), advice: "--value=<pattern>, --append or --all",
  });
}

function unsetCommand(call: Call): number {
  const { p } = call;
  const o: Pick = { all: false, pattern: null, fixed: false };
  call.locationOptions();
  p.group("Filter");
  p.bool("all", "unset all multi-valued config options", (v) => (o.all = v));
  p.str("value", "pattern", "unset multi-valued config options with matching values", (v) => (o.pattern = v));
  p.bool("fixed-value", "use string equality when comparing values to value pattern", (v) => (o.fixed = v));
  const args = p.parse(call.c.args.slice(1), { stopAtNonOption: true });
  call.wantArgs(args, 1);
  if (o.fixed && o.pattern === null) throw fatal("--fixed-value only applies with 'value-pattern'", "USAGE");
  return change(call, args[0]!, null, o);
}

function simpleCommand(run: (call: Call, args: BStr[]) => number | Promise<number>, count: number): (call: Call) => number | Promise<number> {
  return (call) => {
    call.locationOptions();
    const args = call.p.parse(call.c.args.slice(1), { stopAtNonOption: count > 0 });
    call.wantArgs(args, count);
    return run(call, args);
  };
}

const SUBCOMMANDS: Record<string, { usage: string; run: (call: Call) => number | Promise<number> }> = {
  list: { usage: LIST, run: listCommand },
  get: { usage: GET_ALONE, run: getCommand },
  set: { usage: SET, run: setCommand },
  unset: { usage: UNSET, run: unsetCommand },
  "rename-section": { usage: RENAME, run: simpleCommand((call, [from, to]) => rename(call, from!, to!), 2) },
  "remove-section": { usage: REMOVE, run: simpleCommand((call, [name]) => rename(call, name!, null), 1) },
  edit: { usage: EDIT, run: simpleCommand(edit, 0) },
};

// ---- the older way: options for actions

type Action =
  | "get" | "get-all" | "get-regexp" | "get-urlmatch" | "replace-all" | "add" | "unset" | "unset-all"
  | "rename-section" | "remove-section" | "list" | "edit" | "get-color" | "get-colorbool" | "set" | "set-matching";

const ACTIONS: [spec: string, action: Action, help: string][] = [
  ["get", "get", "get value: name [<value-pattern>]"],
  ["get-all", "get-all", "get all values: key [<value-pattern>]"],
  ["get-regexp", "get-regexp", "get values for regexp: name-regex [<value-pattern>]"],
  ["get-urlmatch", "get-urlmatch", "get value specific for the URL: section[.var] URL"],
  ["replace-all", "replace-all", "replace all matching variables: name value [<value-pattern>]"],
  ["add", "add", "add a new variable: name value"],
  ["unset", "unset", "remove a variable: name [<value-pattern>]"],
  ["unset-all", "unset-all", "remove all matches: name [<value-pattern>]"],
  ["rename-section", "rename-section", "rename section: old-name new-name"],
  ["remove-section", "remove-section", "remove a section: name"],
  ["l,list", "list", "list all"],
  ["e,edit", "edit", "open an editor"],
  ["get-color", "get-color", "find the color configured: slot [<default>]"],
  ["get-colorbool", "get-colorbool", "find the color setting: slot [<stdout-is-tty>]"],
];

/** How many arguments each action takes, and from which on a value pattern was given. */
const COUNTS: Record<Action, [min: number, max: number, pattern?: number]> = {
  get: [1, 2, 2], "get-all": [1, 2, 2], "get-regexp": [1, 2, 2], "get-urlmatch": [2, 2], "replace-all": [2, 3, 3], add: [2, 2],
  unset: [1, 2, 2], "unset-all": [1, 2, 2], "rename-section": [2, 2], "remove-section": [1, 1], list: [0, 0], edit: [0, 0],
  "get-color": [1, 2], "get-colorbool": [1, 2], set: [2, 2], "set-matching": [3, 3, 3],
};

function oldStyle(call: Call): number | Promise<number> {
  const { p, show, c } = call;
  let action: Action | null = null;
  let comment: BStr | null = null;
  let fallback: BStr | null = null;
  let fixed = false;
  call.locationOptions();
  p.group("Action");
  for (const [spec, a, help] of ACTIONS) p.mode(spec, help, () => (action = a), { noNeg: true, mode: "action" });
  call.displayOptions();
  p.group("Other");
  p.str("default", "value", "with --get, use default value when missing entry", (v) => (fallback = v));
  p.str("comment", "value", "human-readable comment string (# will be prepended as needed)", (v) => (comment = v));
  p.bool("fixed-value", "use string equality when comparing values to value pattern", (v) => (fixed = v));
  call.includeOption();
  const args = p.parse(c.args, { stopAtNonOption: true });
  call.source();
  if (action === null && args.length === 1 && splitAt(args[0]!) >= 0) throw missingValueFor(call, args[0]!);
  const act = (action ?? ([null, "get", "set", "set-matching"] as const)[args.length] ?? null) as Action | null;
  if (act === null) throw p.fail("no action specified");
  if (["list", "edit", "get-all", "get-regexp", "get-urlmatch"].includes(act)) call.readAll();
  if (show.type !== null && (act === "get-color" || act === "get-colorbool")) throw p.fail("--get-color and variable type are incoherent");
  if (show.nameOnly && act !== "list" && act !== "get-regexp") throw p.fail("--name-only is only applicable to --list or --get-regexp");
  if (show.origin && !["get", "get-all", "get-regexp", "list"].includes(act)) throw p.fail("--show-origin is only applicable to --get, --get-all, --get-regexp, and --list");
  if (fallback !== null && act !== "get") throw p.fail("--default is only applicable to --get");
  if (comment !== null && !["add", "set", "set-matching", "replace-all"].includes(act)) throw p.fail("--comment is only applicable to add/set/replace operations");
  const [min, max, at] = COUNTS[act];
  const pattern = at === undefined ? null : (args[at - 1] ?? null);
  if (fixed && pattern === null) throw p.fail("--fixed-value only applies with 'value-pattern'");
  if (["replace-all", "add", "unset", "unset-all", "rename-section", "remove-section"].includes(act)) call.target();
  call.wantArgs(args, min, max);
  const [name = "", value = ""] = args;
  const look = { name, pattern, fixed, fallback, regexp: false, all: false, names: show.names ?? false };
  const set = (o: EditOptions): number =>
    change(call, name, value, { ...o, pattern, fixed, comment: commentText(comment), advice: "a regexp, --add or --replace-all" });
  if (act === "get-all" || act === "get-regexp" || act === "get-urlmatch") call.c.page();
  switch (act) {
    case "get":
      return lookup(call, { ...look, alone: true });
    case "get-all":
      return lookup(call, { ...look, all: true });
    case "get-regexp":
      return lookup(call, { ...look, all: true, regexp: true, names: true });
    case "get-urlmatch":
      return urlMatch(call, name, value);
    case "set":
    case "set-matching":
      return set({});
    case "replace-all":
      return set({ all: true });
    case "add":
      return set({ append: true });
    case "unset":
    case "unset-all":
      return change(call, name, null, { pattern, fixed, all: act === "unset-all" });
    case "rename-section":
      return rename(call, name, value);
    case "remove-section":
      return rename(call, name, null);
    case "list":
      return list(call);
    case "edit":
      return edit(call);
    case "get-color":
      return getColor(call, name, args[1] ?? null);
    case "get-colorbool":
      return getColorBool(call, name, args[1] ?? null);
  }
}

function getColor(call: Call, slot: BStr, fallback: BStr | null): number {
  const { ctx } = call.c;
  let color: BStr | null = null;
  try {
    for (const e of call.read({ alone: true }).entries) if (e.key === slot) color = call.value(e, "color");
  } catch (e) {
    // Trouble inside a blob is told, but not the end.
    if (!(e instanceof GitError) || call.source().kind !== "blob") throw e;
    if (e.detail !== null) ctx.error(e.detail);
    ctx.error(e.message);
  }
  if (color === null && fallback !== null) {
    color = parseColor(fallback);
    if (color === null) {
      ctx.error(`invalid color value: ${fallback}`);
      ctx.error("unable to parse default color value");
      return 255;
    }
  }
  ctx.out(color ?? "");
  return 0;
}

function getColorBool(call: Call, slot: BStr, tty: BStr | null): number {
  const { ctx } = call.c;
  const isTTY = tty === null ? null : parseBool(tty);
  if (tty !== null && isTTY === null) throw fatal(`bad boolean config value '${tty}' for 'command line'`, "INVALID_ARGUMENT");
  const config = call.read({ alone: true });
  const e = config.entry(slot) ?? (slot === "color.diff" ? config.entry("diff.color") : null) ?? config.entry("color.ui");
  const when = e ? colorWhen(e.value, e.key) : "auto";
  const on = when === "always" || (when === "auto" && autoColor(ctx, config, { isTTY: isTTY ?? ctx.stdout.isTTY }));
  if (tty === null) return on ? 0 : 1;
  ctx.out(`${on}\n`);
  return 0;
}

export function config(c: Invocation): number | Promise<number> {
  const sub = SUBCOMMANDS[c.args[0] ?? ""];
  if (sub) return sub.run(new Call(c, new Options(c.ctx, [sub.usage])));
  const usage = [LIST, GET, SET, UNSET, RENAME, REMOVE, EDIT, COLORBOOL];
  const names = new Options(c.ctx, usage);
  for (const name of Object.keys(SUBCOMMANDS)) names.sub(name, () => {});
  if (isUsageRequest(c.args) || isCompletionRequest(c.args)) names.parse(c.args);
  return oldStyle(new Call(c, new Options(c.ctx, usage)));
}
