import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import { pagerCommand } from "../cli/pager.js";
import type { Env } from "../context.js";
import { missingValue, type Config } from "../config/config.js";
import { grepColors, type GrepColors } from "../grep/colors.js";
import { Expression, type Token } from "../grep/expression.js";
import { Files } from "../grep/files.js";
import { Pattern, type Syntax } from "../grep/pattern.js";
import { Search, type SearchOptions } from "../grep/search.js";
import type { Oid } from "../objects/hash.js";
import { Repository } from "../repository.js";
import { refuseBoth, requirePath } from "../revision/arguments.js";
import { revisions } from "../revision/parse.js";
import { bin, type BStr } from "../util/bytes.js";
import { autoColor, colorWhen, type ColorWhen } from "../util/color.js";
import { fatal, isErrno, strerror } from "../util/errors.js";
import { quotePath, shQuote } from "../util/quote.js";
import { usesUtf8 } from "../util/regex.js";
import { Attributes, lazyIndex } from "../worktree/attributes.js";
import { Pathspec } from "../worktree/pathspec.js";

const USAGE_LINE = "git grep [<options>] [-e] <pattern> [<rev>...] [[--] <path>...]";

/** A pattern as given, compiled once all options are known. */
type Given = { text: BStr; origin: string } | Exclude<Token, Pattern>;

export function grep(c: Invocation): number | Promise<number> {
  return new Grep(c).run();
}

class Grep {
  private readonly config: Config;
  private readonly given: Given[] = [];
  private syntax: Syntax | null = null;
  private ignoreCase = false;
  private word = false;
  private allMatch = false;
  private cached = false;
  private noIndex = false;
  private untracked = false;
  private standard: boolean | null = null;
  private recurse: boolean;
  private textconv = false;
  private maxDepth = -1;
  private fullName: boolean;
  private color: ColorWhen;
  private readonly colors: GrepColors;
  /** The program that is to open the files; "" for the usual one. */
  private pager: BStr | null = null;
  private threads = 0;
  private readonly show: Omit<SearchOptions, "allMatch" | "colors">;

  constructor(private readonly c: Invocation) {
    const { config } = c.maybeRepo ?? Repository.absent(c.ctx);
    this.config = config;
    this.recurse = config.bool("submodule.recurse", false);
    this.fullName = config.bool("grep.fullname", false);
    this.colors = grepColors(config);
    checkThreads(config.int("grep.threads", 0), " for grep.threads");
    const color = config.entry("color.grep") ?? config.entry("color.ui");
    this.color = color ? colorWhen(color.value, color.key) : "auto";
    this.show = {
      invert: false, list: null, count: false, quiet: false, onlyMatching: false, binary: "tell", names: true,
      lineNumbers: config.bool("grep.linenumber", false), columns: config.bool("grep.column", false),
      nul: false, heading: false, breaks: false, before: 0, after: 0, funcName: false, funcBody: false, most: -1,
    };
  }

  private options(): Options {
    const { ctx } = this.c;
    const { show, given } = this;
    const type = (spec: string, help: string, syntax: Syntax) => o.bool(spec, help, (v) => (this.syntax = v ? syntax : null));
    const token = (spec: "and" | "not" | "(" | ")", help: string) => o.flag(spec, help, () => given.push(spec), spec.length === 1 ? { noDash: true } : { noNeg: true });
    const o = new Options(ctx, [USAGE_LINE]);
    o.group()
      .bool("cached", "search in index instead of in the work tree", (v) => (this.cached = v))
      .bool("no-index", "find in contents not managed by git", (v) => (this.noIndex = v))
      .bool("untracked", "search in both tracked and untracked files", (v) => (this.untracked = v))
      .bool("exclude-standard", "ignore files specified via '.gitignore'", (v) => (this.standard = v))
      .bool("recurse-submodules", "recursively search in each submodule", (v) => (this.recurse = v))
      .group()
      .bool("v,invert-match", "show non-matching lines", (v) => (show.invert = v))
      .bool("i,ignore-case", "case insensitive matching", (v) => (this.ignoreCase = v))
      .bool("w,word-regexp", "match patterns only at word boundaries", (v) => (this.word = v))
      .bool("a,text", "process binary files as text", (v) => (show.binary = v ? "text" : "tell"))
      .flag("I", "don't match patterns in binary files", () => (show.binary = "skip"))
      .bool("textconv", "process binary files with textconv filters", (v) => (this.textconv = v))
      .bool("r,recursive", "search in subdirectories (default)", (v) => (this.maxDepth = v ? -1 : 0))
      .int("max-depth", "n", "descend at most <n> levels", (v) => (this.maxDepth = v), { noNeg: true })
      .group();
    type("E,extended-regexp", "use extended POSIX regular expressions", "extended");
    type("G,basic-regexp", "use basic POSIX regular expressions (default)", "basic");
    type("F,fixed-strings", "interpret patterns as fixed strings", "fixed");
    type("P,perl-regexp", "use Perl-compatible regular expressions", "perl");
    o.group()
      .bool("n,line-number", "show line numbers", (v) => (show.lineNumbers = v))
      .bool("column", "show column number of first match", (v) => (show.columns = v))
      .flag("h", "don't show filenames", () => (show.names = false))
      .flag("H", "show filenames", () => (show.names = true))
      .bool("full-name", "show filenames relative to top directory", (v) => (this.fullName = v))
      .bool("l,files-with-matches", "show only filenames instead of matching lines", (v) => (show.list = v ? "matching" : null))
      .bool("name-only", "synonym for --files-with-matches", (v) => (show.list = v ? "matching" : null))
      .bool("L,files-without-match", "show only the names of files without match", (v) => (show.list = v ? "missing" : null))
      .bool("z,null", "print NUL after filenames", (v) => (show.nul = v), { complete: "never" })
      .bool("o,only-matching", "show only matching parts of a line", (v) => (show.onlyMatching = v))
      .bool("c,count", "show the number of matches instead of matching lines", (v) => (show.count = v))
      .color("highlight matches", (when) => (this.color = when))
      .bool("break", "print empty line between matches from different files", (v) => (show.breaks = v))
      .bool("heading", "show filename only once above matches from same file", (v) => (show.heading = v))
      .group()
      .call("C,context", "n", "show <n> context lines before and after matches", (v, off) => {
        if (!off && !/^-?\d+$/.test(v)) throw o.fail("switch `C' expects a numerical value");
        const n = off ? 0 : Number(v);
        show.before = n < 0 ? Infinity : n;
        show.after = Math.max(n, 0);
      })
      .int("B,before-context", "n", "show <n> context lines before matches", (v) => (show.before = v), { noNeg: true, unsigned: true, max: 2 ** 32 - 1 })
      .int("A,after-context", "n", "show <n> context lines after matches", (v) => (show.after = v), { noNeg: true, unsigned: true, max: 2 ** 32 - 1 })
      .int("threads", "n", "use <n> worker threads", (v) => (this.threads = v))
      .num("shortcut for -C NUM", (n) => (show.before = show.after = n))
      .bool("p,show-function", "show a line with the function name before matches", (v) => (show.funcName = v))
      .bool("W,function-context", "show the surrounding function", (v) => (show.funcBody = v))
      .group()
      .call("f", "file", "read patterns from file", (v) => this.readPatterns(v))
      .call("e", "pattern", "match <pattern>", (v) => void given.push({ text: v, origin: "-e option, " }));
    token("and", "combine patterns specified with -e");
    o.flag("or", "", () => {}, { noNeg: true });
    token("not", "");
    token("(", "");
    token(")", "");
    return o
      .bool("q,quiet", "indicate hit with exit status without output", (v) => (show.quiet = v))
      .bool("all-match", "show only matches from files that match all patterns", (v) => (this.allMatch = v))
      .group()
      .opt("O,open-files-in-pager", "pager", "show matching files in the pager", (v, off) => (this.pager = off ? null : v ?? ""), { complete: "never" })
      .bool("ext-grep", "allow calling of grep(1) (ignored by this build)", () => {}, { complete: "never" })
      .int("m,max-count", "n", "maximum number of results per file", (v) => (show.most = v));
  }

  private readPatterns(name: BStr): void {
    const { ctx } = this.c;
    let text: BStr;
    try {
      text = bin(name === "-" ? ctx.stdin.readAll() : ctx.fs.readFile(ctx.abs(name)));
    } catch (e) {
      if (isErrno(e)) throw fatal(`cannot open '${name}': ${strerror(e)}`);
      throw e;
    }
    const lines = text.replace(/\n$/, "").split("\n");
    lines.forEach((l, i) => {
      if (l !== "") this.given.push({ text: l, origin: `In '${name}' at ${i + 1}, ` });
    });
  }

  private chosenSyntax(): Syntax {
    let named = "default";
    for (const e of this.config.all("grep.patterntype")) {
      if (e.value === null) throw missingValue(e);
      if (!/^(?:default|basic|extended|fixed|perl)$/.test(e.value)) throw fatal(`bad grep.patterntype argument: ${e.value}`, "CONFIG_INVALID");
      named = e.value;
    }
    const extended = this.config.bool("grep.extendedregexp", false);
    return this.syntax ?? (named === "default" ? (extended ? "extended" : "basic") : (named as Syntax));
  }

  private expression(columns: boolean): Expression {
    const o = { syntax: this.chosenSyntax(), ignoreCase: this.ignoreCase, word: this.word, utf8: usesUtf8(this.c.ctx.env) };
    const tokens = this.given.flatMap((g): Token[] => (typeof g === "string" ? [g] : g.text.split("\n").map((t) => new Pattern(t, g.origin, o))));
    return new Expression(tokens, { allMatch: this.allMatch, columns });
  }

  run(): number | Promise<number> {
    const { c, show, given } = this;
    const { ctx } = c;
    const options = this.options();
    const args = options.parse(c.args, { keepDashDash: true, stopAtNonOption: true });
    if (!c.maybeRepo && !this.noIndex && this.config.bool("grep.fallbacktonoindex", false)) this.noIndex = true;
    const inTree = !this.noIndex && !this.untracked;
    const around = this.noIndex ? c.maybeRepo : c.repo;
    // Without a work tree there still is the directory of the user.
    const repo = !around ? Repository.absent(ctx) : !inTree && around.layout.prefix === null ? Repository.absent(ctx.derive({ env: withoutPlace(ctx.env) })) : around;
    if (!given.length) {
      if (args[0] === "--" && args.length > 1) args.shift();
      const text = args.shift();
      if (text === undefined || text === "--") throw fatal("no pattern given");
      given.push({ text, origin: "command line, " });
    }
    const { objects, paths } = this.split(repo, args, inTree);
    if (this.recurse && this.untracked) throw fatal("--untracked not supported with --recurse-submodules");
    if (show.most === 0) return 1;
    checkThreads(this.threads);
    const expr = this.expression(show.columns);
    if (this.untracked && this.cached) throw fatal("options '--untracked' and '--cached' cannot be used together");
    if (this.noIndex && this.cached) throw fatal("options '--no-index' and '--cached' cannot be used together");
    if (inTree && this.standard !== null) throw fatal("--[no-]exclude-standard cannot be used for tracked contents");
    if (this.cached && objects.length) throw fatal("both --cached and trees are given");
    if (inTree && !this.cached && !objects.length) repo.enterWorkTree();

    const attributes = new Attributes(repo, "checkin", lazyIndex(repo));
    const spec = Pathspec.parse(repo, paths, { preferCwd: true, anyTree: this.noIndex && !around }, () => attributes).limitedTo(this.maxDepth);
    const chosen = this.pager === "" ? pagerCommand(ctx, this.config, null) : this.pager;
    // What only prints is done here, with all the lines.
    const pager = this.pager === "" && chosen === "cat" ? null : chosen;
    if (pager !== null && (this.cached || objects.length)) throw fatal("--open-files-in-pager only works on the worktree");
    if (pager === null && !show.quiet) c.page();
    const wanted = pager === null ? show : { ...show, list: "matching" as const, nul: true };
    const colored = pager === null && (this.color === "always" || (this.color === "auto" && autoColor(ctx, this.config, ctx.stdout)));
    const found: BStr[] = [];
    const search = new Search(expr, { ...wanted, allMatch: this.allMatch, colors: colored ? this.colors : null }, (s) => (pager === null ? ctx.out(s) : found.push(s.slice(0, -1))));
    const quoteHigh = this.config.bool("core.quotepath", true);
    let hit = false;
    const files = new Files(
      repo,
      {
        spec,
        recurse: this.recurse,
        textconv: this.textconv,
        name: (path, tree) => {
          const p = this.fullName ? path : repo.relPath(path);
          return (tree === null ? "" : `${tree}:`) + (show.nul || pager !== null ? p : quotePath(p, quoteHigh));
        },
      },
      (f) => {
        if (show.binary !== "text") attributes.checkSource();
        if (search.file(f)) hit = true;
        return !(hit && show.quiet);
      },
    );
    if (objects.length) {
      for (const { oid, name } of objects) if (!files.object(oid, name)) break;
    } else if (inTree) files.tracked(this.cached);
    else files.all(this.standard ?? !this.noIndex, this.noIndex);
    if (pager !== null && hit) return this.open(pager, found);
    return hit ? 0 : 1;
  }

  /** Revisions come first, unless "--" says otherwise. */
  private split(repo: Repository, args: BStr[], inTree: boolean): { objects: { oid: Oid; name: BStr }[]; paths: BStr[] } {
    const objects: { oid: Oid; name: BStr }[] = [];
    const dashes = args.indexOf("--");
    let i = 0;
    for (; i < args.length && i !== dashes; i++) {
      const name = args[i]!;
      if (!inTree) {
        if (dashes >= 0) throw fatal("--no-index or --untracked cannot be used with revs");
        break;
      }
      const oid = revisions(repo).find(name)?.oid;
      if (oid === undefined) {
        if (dashes >= 0) throw fatal(`unable to resolve revision: ${name}`);
        break;
      }
      if (dashes < 0) refuseBoth(repo, name);
      objects.push({ oid, name });
    }
    if (dashes >= 0) return { objects, paths: args.slice(dashes + 1) };
    for (let k = i; k < args.length; k++) requirePath(repo, args[k]!, k === i && inTree);
    return { objects, paths: args.slice(i) };
  }

  private async open(pager: BStr, files: BStr[]): Promise<number> {
    const { ctx } = this.c;
    const [only, second] = this.given;
    const program = /(?:^|\/)(less|vi)$/.exec(pager)?.[1];
    const jump: BStr[] = [];
    if (program && !second && only && typeof only !== "string") {
      if (program === "less" && this.ignoreCase) jump.push("-I");
      jump.push(`+/${program === "less" ? "*" : ""}${only.text}`);
    }
    const cmd = [...jump, ...files].map(shQuote).join(" ");
    const r = await ctx.runForUser([`${pager} ${cmd}`], { shell: true });
    return r.status;
  }
}

/** The environment without the names of a repository. */
function withoutPlace(env: Env): Env {
  const out = { ...env };
  delete out["GIT_DIR"];
  delete out["GIT_WORK_TREE"];
  return out;
}

/** There is only one thread, but numbers that make no sense are refused as ever. */
function checkThreads(n: number, where = ""): void {
  if (n < 0) throw fatal(`invalid number of threads specified (${n})${where}`);
}
