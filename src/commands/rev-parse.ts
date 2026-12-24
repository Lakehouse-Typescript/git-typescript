import type { Invocation } from "../cli/command.js";
import { checkSettings } from "../config/check.js";
import { Options } from "../cli/options.js";
import { regularArguments, type ParseoptFlags } from "../cli/parseopt.js";
import { storageText } from "../format.js";
import type { Oid } from "../objects/hash.js";
import { RefShortener } from "../refs/shorten.js";
import { Repository } from "../repository.js";
import { requirePath } from "../revision/arguments.js";
import { bisectTerms } from "../revision/bisect-terms.js";
import { mergeBases } from "../revision/graph.js";
import { revisions } from "../revision/parse.js";
import { splitRange } from "../revision/ranges.js";
import { RefSets } from "../revision/ref-sets.js";
import { isGitDir, readGitFile } from "../setup.js";
import { LOCAL_ENV } from "../submodule/repo.js";
import { superprojectWorkTree } from "../submodule/superproject.js";
import { bin, type BStr } from "../util/bytes.js";
import { approxidate } from "../util/date.js";
import { ExitError, fatal, GitError } from "../util/errors.js";
import { shQuote } from "../util/quote.js";
import { PathPrinter } from "./rev-parse-paths.js";

const USAGE = `usage: git rev-parse --parseopt [<options>] -- [<args>...]
   or: git rev-parse --sq-quote [<arg>...]
   or: git rev-parse [<options>] [<arg>...]

Run "git rev-parse --parseopt -h" for more information on the first usage.
`;

export function revParse(c: Invocation): number {
  const { ctx, args } = c;
  const [first] = args;
  if (first === "--parseopt") return parseopt(c, args.slice(1));
  if (first === "--sq-quote") {
    ctx.out(args.slice(1).map((a) => " " + shQuote(a)).join("") + "\n");
    return 0;
  }
  if (first === "-h" || (first === "--help-all" && args.length === 1)) {
    if (args.length === 1) ctx.out(USAGE);
    else ctx.err(USAGE);
    return args.length === 1 ? 0 : 129;
  }
  return new RevParse(c).run();
}

function parseopt(c: Invocation, args: BStr[]): number {
  const { ctx } = c;
  const f: ParseoptFlags = {};
  const p = new Options(ctx, ["git rev-parse --parseopt [<options>] -- [<args>...]"])
    .bool("keep-dashdash", "keep the `--` passed as an arg", (v) => (f.keepDashDash = v))
    .bool("stop-at-non-option", "stop parsing after the first non-option argument", (v) => (f.stopAtNonOption = v))
    .bool("stuck-long", "output in stuck long form", (v) => (f.stuckLong = v));
  const rest = p.parse(args, { keepDashDash: true });
  if (rest[0] !== "--") throw p.usageError();
  ctx.out(regularArguments(ctx, bin(ctx.stdin.readAll()), rest.slice(1), f));
  return 0;
}

/** Options that mean something to rev-list, apart from those handled here. */
const REVISION_FLAGS = new Set([
  "--all", "--bisect", "--branches", "--date-order", "--dense", "--header", "--ignore-missing", "--no-max-parents", "--no-merges", "--no-min-parents",
  "--objects", "--objects-edge", "--parents", "--pretty", "--remotes", "--sparse", "--tags", "--topo-order", "--unpacked",
]);
const isRevisionFlag = (a: BStr): boolean => REVISION_FLAGS.has(a) || /^(--(max|min)-age=|--max-count=|--(max|min)-parents=|-n|-\d)/.test(a);

type Naming = "object" | "symbolic" | "full" | "abbreviated";

class RevParse {
  private repository: Repository | null;
  private readonly args: BStr[];
  private at = 0;
  private readonly hasDashDash: boolean;

  // What is shown.
  private revisionWords = true;
  private otherWords = true;
  private flags = true;
  private nonFlags = true;

  // How it is shown.
  private quoted = false;
  private inverted = false;
  private naming: Naming = "object";
  private strict: boolean | null = null;
  private short: number | null = null;
  /** Put before file names. */
  private filePrefix: BStr | null = null;

  private fallback: BStr | null = null;
  private verify = false;
  private quiet = false;
  /** The one revision found with --verify. */
  private single: { oid: Oid; name: BStr; exclude: boolean } | null = null;
  private count = 0;

  private paths: PathPrinter | null = null;
  private sets: RefSets | null = null;

  constructor(private readonly c: Invocation) {
    this.repository = c.maybeRepo;
    this.args = c.args;
    this.hasDashDash = c.args.includes("--");
  }

  private get repo(): Repository {
    if (!this.repository) {
      const { ctx } = this.c;
      this.repository = Repository.discover(ctx);
      if (this.repository.workTree !== null) ctx.trace.repo(this.repository.workTree);
      checkSettings(ctx, this.repository.config);
      this.repository.checkStorage();
    }
    return this.repository;
  }

  run(): number {
    const { args } = this;
    if (!args.length) {
      void this.repo;
      return 0;
    }
    let optionsOver = false;
    /** 1 after the first path, 2 after "--". */
    let onlyPaths = 0;
    for (this.at = 0; this.at < args.length; this.at++) {
      const a = args[this.at]!;
      if (onlyPaths) {
        if (this.file(a) && onlyPaths < 2) requirePath(this.repo, a, false);
        continue;
      }
      if (a === "--") {
        void this.repo;
        onlyPaths = 2;
        if (this.nonFlags && this.otherWords) this.file(a);
        continue;
      }
      if (!optionsOver && a.startsWith("-")) {
        if (this.early(a)) continue;
        void this.repo;
        if (a === "--end-of-options") {
          optionsOver = true;
          if (this.flags) this.word(a);
          continue;
        }
        if (this.option(a) || this.pathOption(a) || this.refOption(a)) continue;
        this.flag(a, isRevisionFlag(a));
        continue;
      }
      void this.repo;
      if (this.range(a) || this.parents(a) || this.one(a)) continue;
      if (this.verify) throw this.notSingle();
      if (this.hasDashDash) throw fatal(`bad revision '${a}'`, "REVISION_NOT_FOUND");
      onlyPaths = 1;
      if (!this.file(a)) break;
      requirePath(this.repo, a, true);
    }
    return this.finish();
  }

  private finish(): number {
    const { single } = this;
    if (!this.verify) {
      this.showDefault();
      return 0;
    }
    if (this.count === 1 && single) {
      this.revision(single.oid, single.name, single.exclude);
      return 0;
    }
    if (this.count === 0 && this.showDefault()) return 0;
    throw this.notSingle();
  }

  private notSingle(): GitError {
    if (this.quiet) throw new ExitError(1);
    return fatal("Needed a single revision", "REVISION_NOT_FOUND");
  }

  /** The value of an option in the next word. */
  private value(option: BStr): BStr {
    const v = this.args[++this.at];
    if (v === undefined) throw fatal(`${option} requires an argument`, "INVALID_ARGUMENT");
    return v;
  }

  // ---- options

  /** Options that work without a repository. */
  private early(a: BStr): boolean {
    const { ctx } = this.c;
    if (a === "--local-env-vars") {
      ctx.out(LOCAL_ENV.join("\n") + "\n");
      return true;
    }
    if (a !== "--resolve-git-dir") return false;
    const path = this.value(a);
    const abs = ctx.abs(path);
    let found = isGitDir(ctx, abs) ? path : null;
    if (found === null) found = this.quietly(() => readGitFile(ctx, abs));
    if (found === null) throw fatal(`not a gitdir '${path}'`, "NOT_A_REPOSITORY");
    ctx.out(found + "\n");
    return true;
  }
  private quietly<T>(f: () => T): T | null {
    try {
      return f();
    } catch (e) {
      if (e instanceof GitError) return null;
      throw e;
    }
  }

  private option(a: BStr): boolean {
    const eq = a.indexOf("=");
    const v = eq < 0 ? null : a.slice(eq + 1);
    switch (eq < 0 ? a : a.slice(0, eq)) {
      case "--default":
        if (v !== null) return false;
        this.fallback = this.value(a);
        return true;
      case "--prefix":
        if (v !== null) return false;
        this.filePrefix = this.value(a);
        this.repo.layout.prefix = this.filePrefix;
        return true;
      case "--revs-only": if (v !== null) return false; this.otherWords = false; return true;
      case "--no-revs": if (v !== null) return false; this.revisionWords = false; return true;
      case "--flags": if (v !== null) return false; this.nonFlags = false; return true;
      case "--no-flags": if (v !== null) return false; this.flags = false; return true;
      case "--verify": if (v !== null) return false; this.wantSingle(); return true;
      case "--quiet":
      case "-q": if (v !== null) return false; this.quiet = true; return true;
      case "--sq": if (v !== null) return false; this.quoted = true; return true;
      case "--not": if (v !== null) return false; this.inverted = !this.inverted; return true;
      case "--symbolic": if (v !== null) return false; this.naming = "symbolic"; return true;
      case "--symbolic-full-name": if (v !== null) return false; this.naming = "full"; return true;
      case "--short": {
        const { hexsz } = this.repo.algo;
        this.wantSingle();
        this.short = v === null ? -1 : Math.min(Math.max(parseInt(v, 10) || 0, 4), hexsz);
        return true;
      }
      case "--abbrev-ref":
        if (v !== null && v !== "strict" && v !== "loose") throw fatal(`unknown mode for --abbrev-ref: ${v}`, "INVALID_ARGUMENT");
        this.naming = "abbreviated";
        this.strict = v === null ? null : v === "strict";
        return true;
      case "--output-object-format": {
        const { name } = this.repo.algo;
        if (v === null) throw fatal("no object format specified", "INVALID_ARGUMENT");
        if (v !== name && v !== "storage") throw fatal(`unsupported object format: ${v}`, "UNSUPPORTED");
        return true;
      }
      case "-n":
        if (v !== null) return false;
        this.flag(a, true);
        this.flag(this.value(a), true);
        return true;
      case "--since":
      case "--after": return v !== null && this.date("--max-age=", v);
      case "--until":
      case "--before": return v !== null && this.date("--min-age=", v);
      case "--disambiguate":
        if (v === null) return false;
        if (/^[0-9a-f]{2,}$/i.test(v) && v.length <= this.repo.algo.hexsz) for (const oid of this.repo.odb.expand(v)) this.revision(oid, null);
        return true;
    }
    return false;
  }

  private wantSingle(): void {
    this.verify = true;
    this.flags = this.otherWords = false;
  }

  private date(option: BStr, v: BStr): boolean {
    if (this.flags && this.revisionWords) this.word(option + approxidate(v, this.c.ctx.clock).time);
    return true;
  }

  /** Questions about where things are and what the repository is like. */
  private pathOption(a: BStr): boolean {
    const { repo } = this;
    const { ctx } = this.c;
    const p = (this.paths ??= new PathPrinter(repo));
    if (a === "--path-format") throw fatal("--path-format requires an argument", "INVALID_ARGUMENT");
    if (a.startsWith("--path-format=")) {
      const v = a.slice(14);
      if (v !== "absolute" && v !== "relative") throw fatal(`unknown argument to --path-format: ${v}`, "INVALID_ARGUMENT");
      p.format = v;
      return true;
    }
    if (a === "--git-path") {
      ctx.out(p.gitPath(this.value(a)) + "\n");
      return true;
    }
    if (a === "--show-superproject-working-tree") {
      const dir = superprojectWorkTree(repo);
      if (dir !== null) ctx.out(p.print(dir, dir) + "\n");
      return true;
    }
    if (a === "--show-cdup") {
      if (repo.workTree !== null) ctx.out(p.up() + "\n");
      return true;
    }
    if (a === "--shared-index-path") {
      const base = repo.readIndex().sharedBase;
      if (base !== null) ctx.out(p.gitPath(`sharedindex.${base}`) + "\n");
      return true;
    }
    const answer = this.answer(a, p);
    if (answer === null) return false;
    ctx.out(answer + "\n");
    return true;
  }

  private answer(a: BStr, p: PathPrinter): BStr | null {
    const { repo } = this;
    const { layout } = repo;
    if (a === "--show-object-format" || a.startsWith("--show-object-format=")) {
      const v = a.slice(21) || "storage";
      if (v === "compat") return "";
      if (v !== "storage" && v !== "input" && v !== "output") throw fatal(`unknown mode for --show-object-format: ${v}`, "INVALID_ARGUMENT");
      return repo.algo.name;
    }
    switch (a) {
      case "--git-dir": return p.gitDir();
      case "--git-common-dir": return p.commonDir();
      case "--absolute-git-dir": return p.real(repo.gitDir);
      case "--show-toplevel": {
        const top = repo.workTree;
        if (top === null) throw fatal("this operation must be run in a work tree", "INVALID_ARGUMENT");
        return p.print(top, top);
      }
      case "--show-prefix": return repo.prefix;
      case "--is-inside-git-dir": return String(p.insideGitDir);
      case "--is-inside-work-tree": return String(p.insideWorkTree);
      case "--is-bare-repository": return String(repo.bare);
      case "--is-shallow-repository": return String(repo.shallow.size > 0);
      case "--show-ref-format":
      case "--show-ref-storage-format": return storageText({ name: layout.refFormat, payload: layout.refPayload });
      case "--show-object-storage-format": return storageText({ name: "files", payload: layout.objectPayload });
    }
    return null;
  }

  /** --all, --branches and so on. */
  private refOption(a: BStr): boolean {
    if (a === "--bisect") {
      const { bad, good } = bisectTerms(this.repo);
      for (const r of this.repo.refs.list(`refs/bisect/${bad}`)) if (r.oid !== null) this.revision(r.oid, r.name);
      for (const r of this.repo.refs.list(`refs/bisect/${good}`)) if (r.oid !== null) this.revision(r.oid, r.name, true);
      return true;
    }
    if (!/^--(all$|(branches|tags|remotes)(=|$)|(glob|exclude|exclude-hidden)=)/.test(a)) return false;
    const r = (this.sets ??= new RefSets(this.repo)).option(this.args, this.at);
    // Said already what was wrong.
    if (!r) throw new ExitError(255);
    for (const ref of r.refs ?? []) if (ref.oid !== null) this.revision(ref.oid, ref.name);
    return true;
  }

  // ---- revisions

  /** `a..b` and `a...b`. */
  private range(a: BStr): boolean {
    const r = splitRange(a);
    if (!r) return false;
    const { repo } = this;
    const find = (s: BStr): Oid | null => revisions(repo).find(s, { want: "committish", quiet: true })?.oid ?? null;
    const from = find(r.left);
    const to = from === null ? null : find(r.right);
    if (from === null || to === null) return false;
    this.revision(to, r.right);
    this.revision(from, r.left, !r.symmetric);
    if (!r.symmetric) return true;
    const x = revisions(repo).commitOf(from);
    const y = x === null ? null : revisions(repo).commitOf(to);
    if (x === null || y === null) return false;
    for (const base of mergeBases(repo, x, y)) this.revision(base, null, true);
    return true;
  }

  /** `a^@`, `a^!` and `a^-n`. */
  private parents(a: BStr): boolean {
    const m = /^([^]+)\^(@|!|-(\d*))$/.exec(a);
    if (!m) return false;
    const { repo } = this;
    const name = m[1]!;
    const oid = revisions(repo).find(name, { want: "committish", quiet: true })?.oid;
    const c = oid === undefined ? null : revisions(repo).commitOf(oid);
    if (oid === undefined || c === null) return false;
    const { parents } = repo.node(c);
    const n = m[2]!.startsWith("-") ? (m[3] === "" ? 1 : Number(m[3])) : 0;
    if (n > parents.length || (n === 0 && m[2]!.startsWith("-"))) return false;
    const itself = m[2] !== "@";
    if (itself) this.revision(oid, name);
    parents.forEach((p, i) => {
      if (!n || n === i + 1) this.revision(p, `${name}^${i + 1}`, itself);
    });
    return true;
  }

  private one(a: BStr): boolean {
    const exclude = a.startsWith("^");
    const name = exclude ? a.slice(1) : a;
    const oid = this.find(name);
    if (oid === undefined) return false;
    if (!this.verify) this.revision(oid, name, exclude);
    else {
      if (this.count++) throw this.notSingle();
      this.single = { oid, name, exclude };
    }
    return true;
  }

  private find(name: BStr): Oid | undefined {
    try {
      return revisions(this.repo).find(name, { quiet: this.quiet, mistyped: true })?.oid;
    } catch (e) {
      if (!this.quiet || !(e instanceof GitError)) throw e;
      // A reflog that ends too early is fatal even when nothing may be said about it.
      if (e.code === "NOT_FOUND") throw new ExitError(128);
      return undefined;
    }
  }

  private showDefault(): boolean {
    const name = this.fallback;
    if (name === null) return false;
    this.fallback = null;
    const oid = this.quietly(() => revisions(this.repo).find(name, { quiet: true })?.oid ?? null);
    if (oid === null) return false;
    this.revision(oid, name);
    return true;
  }

  // ---- output

  private word(s: BStr): void {
    this.c.ctx.out(this.quoted ? shQuote(s) + " " : s + "\n");
  }

  private revision(oid: Oid, name: BStr | null, exclude = false): void {
    if (!this.revisionWords) return;
    this.fallback = null;
    const { repo } = this;
    let text: BStr = this.short === null ? oid : revisions(repo).abbrev(oid, this.short);
    if (name !== null && this.naming === "symbolic") text = name;
    else if (name !== null && this.naming !== "object") {
      const r = revisions(repo).findRef(name);
      if (!r) return;
      if (r.count > 1) {
        repo.ctx.error(`refname '${name}' is ambiguous`);
        return;
      }
      text = this.naming === "full" ? r.ref : new RefShortener(repo.refs, this.strict ?? repo.config.bool("core.warnambiguousrefs", true)).shorten(r.ref);
    }
    if (exclude !== this.inverted) this.c.ctx.out("^");
    this.word(text);
  }

  private flag(a: BStr, revision: boolean): void {
    if (this.flags && (revision ? this.revisionWords : this.otherWords)) this.word(a);
  }

  private file(a: BStr): boolean {
    this.showDefault();
    if (!this.nonFlags || !this.otherWords) return false;
    this.word(this.filePrefix !== null && a !== "--" ? this.filePrefix + a : a);
    return true;
  }
}
