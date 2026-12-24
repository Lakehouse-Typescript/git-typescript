import type { Config } from "../config/config.js";
import { isLnk, S_IFGITLINK, S_IFMT, S_IFREG } from "../platform/types.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { fatal, GitError } from "../util/errors.js";
import { posixRegExp, regexProblem, usesUtf8 } from "../util/regex.js";
import { Attributes } from "../worktree/attributes.js";
import { isBinary } from "../worktree/convert.js";
import { sideBytes } from "./content.js";
import type { DiffContext } from "./diffcore.js";
import { LANGUAGES } from "./languages.js";
import { byPattern, type Splitter } from "./tokens.js";
import { algorithmName } from "./options.js";
import type { DiffPair, DiffSide } from "./types.js";
import type { DiffAlgorithm } from "./xdiff.js";
import { wsRuleFor, type WsRule } from "./whitespace.js";

/** Text to show after "@@ ... @@" when a line starts a function, or null. The line comes without its newline. */
export type FuncMatcher = (line: BStr) => BStr | null;

/** How files of one kind are compared: built in, or set up as diff.<name>.* and chosen by attribute. */
export interface DiffDriver {
  name: BStr;
  /** null: look at the content. */
  binary: boolean | null;
  command: BStr | null;
  trustExitCode: boolean;
  algorithm: DiffAlgorithm | null;
  func: FuncMatcher | null;
  words: Splitter | null;
  textconv: BStr | null;
  cacheTextconv: boolean;
}

/** About what fits into one string. */
const LONGEST_TEXT = 500 * 1024 * 1024;

const bare = (name: BStr): DiffDriver => ({
  name, binary: null, command: null, trustExitCode: false, algorithm: null, func: null, words: null, textconv: null, cacheTextconv: false,
});

/** Rules tried in order; the first that matches decides, and one starting with "!" means "not a function". */
export function funcMatcher(patterns: BStr, extended: boolean, utf8 = false): FuncMatcher {
  const list = patterns.split("\n");
  const rules = list.map((p, i) => {
    const not = p[0] === "!";
    if (not && i === list.length - 1) throw fatal(`Last expression must not be negated: ${p}`, "CONFIG_INVALID");
    try {
      return { not, re: posixRegExp(not ? p.slice(1) : p, { extended, utf8 }) };
    } catch (e) {
      if (e instanceof GitError) throw fatal(`Invalid regexp to look for hunk header: ${not ? p.slice(1) : p}`, "CONFIG_INVALID");
      throw e;
    }
  });
  return firstRule(rules);
}

function firstRule(rules: readonly { not: boolean; re: RegExp }[]): FuncMatcher {
  return (line) => {
    for (const { not, re } of rules) {
      const m = re.exec(line);
      if (m) return not ? null : (m[1] ?? m[0]);
    }
    return null;
  };
}

export function wordPattern(p: BStr, utf8: boolean): Splitter {
  const o = { extended: true, global: true, utf8 };
  if (regexProblem(p, o) !== null) throw fatal(`invalid regular expression: ${p}`);
  return byPattern(posixRegExp(p, o));
}

export class DriverSet {
  private readonly byName = new Map<BStr, DiffDriver | null>();
  private static readonly cache = new WeakMap<object, DriverSet>();
  private readonly plain: DiffDriver;
  constructor(
    readonly attributes: Attributes | null,
    private readonly config: Config | null,
    /** Files beyond this count as binary; null for what the settings say. */
    private limit: number | null,
    private readonly utf8 = false,
  ) {
    this.plain = this.named("default") ?? bare("default");
  }

  private get bigFile(): number {
    return (this.limit ??= this.config!.int("core.bigfilethreshold", 512 * 1024 * 1024));
  }

  static of(repo: Repository | null, cx: DiffContext = {}): DriverSet {
    if (!repo) return outside(cx);
    const attributes = cx.named ?? cx.wt?.converter().attributes ?? null;
    const key = attributes ?? repo;
    let s = DriverSet.cache.get(key);
    if (!s) {
      s = new DriverSet(attributes ?? new Attributes(repo), repo.config, null, usesUtf8(repo.ctx.env));
      DriverSet.cache.set(key, s);
    }
    return s;
  }

  private named(name: BStr): DiffDriver | null {
    let d = this.byName.get(name);
    if (d !== undefined) return d;
    const lang = Object.hasOwn(LANGUAGES, name) ? LANGUAGES[name] : undefined;
    const key = `diff.${name}.`;
    const c = this.config;
    const own = c?.entries.some((e) => e.key.startsWith(key)) ?? false;
    if (!lang && !own) {
      this.byName.set(name, null);
      return null;
    }
    d = bare(name);
    if (lang) {
      // Without "s", a carriage return would end what "." matches.
      const rules = (l: readonly RegExp[], not: boolean): { not: boolean; re: RegExp }[] => l.map((re) => ({ not, re: new RegExp(re.source, `${re.flags}s`) }));
      d.func = firstRule([...rules(lang.not ?? [], true), ...rules(lang.heads, false)]);
      d.words = lang.words ?? null;
    }
    if (c && own) {
      const plain = c.entry(key + "funcname");
      const ext = c.entry(key + "xfuncname");
      if (plain || ext) {
        const late = plain && ext ? c.entries.indexOf(plain) > c.entries.indexOf(ext) : !!plain;
        d.func = funcMatcher(c.get(key + (late ? "funcname" : "xfuncname"))!, !late, this.utf8);
      }
      const b = c.entry(key + "binary");
      if (b) d.binary = b.value?.toLowerCase() === "auto" ? null : c.bool(key + "binary", true);
      d.command = c.get(key + "command");
      d.trustExitCode = c.bool(key + "trustexitcode", false);
      d.textconv = c.get(key + "textconv");
      d.cacheTextconv = c.bool(key + "cachetextconv", false);
      const w = c.get(key + "wordregex");
      if (w !== null) d.words = wordPattern(w, this.utf8);
      const a = c.get(key + "algorithm");
      if (a !== null) {
        d.algorithm = algorithmName(a);
        if (!d.algorithm) throw fatal(`unknown value for config '${key}algorithm': ${a}`, "CONFIG_INVALID");
      }
    }
    this.byName.set(name, d);
    return d;
  }

  forPath(path: BStr): DiffDriver {
    const v = this.attributes?.get(path, "diff");
    if (v === undefined) return this.plain;
    if (v === true) return { ...bare("set"), binary: false };
    if (v === false) return { ...bare("unset"), binary: true };
    return this.named(v) ?? this.plain;
  }

  /** The driver, when files of this path are turned into text before comparing. */
  converter(s: DiffSide): DiffDriver | null {
    if ((s.mode & S_IFMT) !== S_IFREG) return null;
    const d = this.forPath(s.path);
    return d.textconv === null ? null : d;
  }

  /** Big files count as binary, unless `anySize` asks first: a patch with binary data in it shows them as text if they are. */
  isBinary(s: DiffSide, repo: Repository | null, cx: DiffContext, anySize = false): boolean {
    if (s.mode === 0) return false;
    if (s.binary !== undefined) return s.binary;
    const d = isLnk(s.mode) ? bare("") : this.forPath(s.path);
    if (d.binary !== null) return (s.binary = d.binary);
    const most = anySize ? Math.max(this.bigFile, LONGEST_TEXT) : this.bigFile;
    if (!s.data && (s.mode & S_IFMT) !== S_IFGITLINK && !s.worktree && !s.read && (repo?.odb.tryInfo(s.oid)?.size ?? 0) > most) return (s.binary = true);
    const b = sideBytes(s, repo, cx);
    return (s.binary = b.length > most || isBinary(b));
  }

  /** Whitespace rule for a pair. Links never end in a newline, so that is no error there. */
  wsRule(repo: Repository | null, { one, two }: DiffPair): WsRule {
    const rule = wsRuleFor(repo, this.attributes, two.path);
    return rule.incompleteLine && isLnk((two.mode ? two : one).mode) ? { ...rule, incompleteLine: false } : rule;
  }
}

const elsewhere = new WeakMap<object, DriverSet>();
/** Drivers for files that belong to no repository. */
function outside(cx: DiffContext): DriverSet {
  const { ctx, config } = cx;
  if (!ctx || !config) return new DriverSet(null, null, Infinity);
  let s = elsewhere.get(ctx);
  if (!s) elsewhere.set(ctx, (s = new DriverSet(new Attributes({ ctx, config }), config, Infinity, usesUtf8(ctx.env))));
  return s;
}
