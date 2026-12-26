import type { Context } from "../context.js";
import type { ColorWhen } from "../util/color.js";
import type { BStr } from "../util/bytes.js";
import { ExitError, fatal, GitError } from "../util/errors.js";

/** Extra traits of an option. All default to off. */
export interface OptTraits {
  /** `--no-x` is refused. */
  noNeg?: boolean;
  /** Listed only by --help-all. */
  hidden?: boolean;
  /** Left out of completion, or completed as if it had no value. */
  complete?: "never" | "bare";
  /** Group of options that exclude each other. */
  mode?: string;
  /** Matches an argument without dashes, such as "+". */
  noDash?: boolean;
  /** Another spelling of a long option; never makes an abbreviation ambiguous. */
  aliasOf?: string;
  /** Stop here and leave the rest, the option included, unparsed. */
  stop?: boolean;
  /** Text that replaces the argument hint in usage. */
  hint?: string;
  /** Value to use when a required one is missing at the end of the command line. */
  whenLast?: BStr;
}

type Kind = "flag" | "required" | "optional" | "number" | "group" | "text" | "sub";

interface Opt extends OptTraits {
  kind: Kind;
  short?: string;
  long?: string;
  arg?: string;
  help: string;
  /** `value` is null when absent; `off` for `--no-x`. `how` is the option as typed, for messages. */
  apply(value: BStr | null, off: boolean, how: Spelled): void;
}

export interface Spelled {
  /** As in "option `foo'" or "switch `f'". */
  readonly described: string;
  /** With its dashes. */
  readonly dashed: string;
}

export interface ParseFlags {
  /** Keep "--" in the result. */
  keepDashDash?: boolean;
  stopAtNonOption?: boolean;
  /** Pass unknown options through instead of failing. */
  keepUnknown?: boolean;
  /** A missing subcommand is fine. */
  subOptional?: boolean;
  /** No built-in -h. */
  noHelp?: boolean;
  /** Prints the usage text somewhere else than on standard output. */
  help?: (usage: string) => void;
  /** Accept abbreviations but report unknown names instead of failing. */
  probe?: boolean;
}

const OPT_COLUMN = 26;

/** Exit status for wrong usage. */
export const USAGE = 129;

/**
 * Declares and parses the options of one command, the way git's commands do:
 * unique abbreviations, bundled switches, `--no-` forms, `-h`.
 */
export class Options {
  private readonly opts: Opt[] = [];
  private modeUsed = new Map<string, Spelled>();
  /** Set when parsing stopped because of "--". */
  sawDashDash = false;

  constructor(
    private readonly ctx: Context,
    /** Synopsis lines without "usage: "; continuation lines carry their own indentation. */
    private readonly usageLines: readonly string[],
  ) {}

  private add(o: Opt): this {
    this.opts.push(o);
    return this;
  }
  private static names(spec: string): { short?: string; long?: string } {
    if (spec.length === 1) return { short: spec };
    const c = spec.indexOf(",");
    if (c === 1) return { short: spec[0]!, long: spec.slice(2) };
    return { long: spec };
  }

  // ---- declaring

  /** Title for the options that follow; "" just separates them. */
  group(title = "", t: OptTraits = {}): this {
    return this.add({ kind: "group", help: title, ...t, apply() {} });
  }
  /** Free text in the usage message. */
  text(t: string): this {
    return this.add({ kind: "text", help: t, apply() {} });
  }
  bool(spec: string, help: string, set: (v: boolean) => void, t: OptTraits = {}): this {
    return this.add({ kind: "flag", ...Options.names(spec), help, ...t, apply: (_v, off) => set(!off) });
  }
  /** A switch without a value and without a negative form. */
  flag(spec: string, help: string, set: () => void, t: OptTraits = {}): this {
    return this.add({ kind: "flag", ...Options.names(spec), help, noNeg: true, ...t, apply: () => set() });
  }
  /** One of several exclusive actions. */
  mode(spec: string, help: string, set: () => void, t: OptTraits = {}): this {
    return this.flag(spec, help, set, { mode: "mode", ...t });
  }
  /** Repeatable; `set` gets the new count, 0 for the negative form. */
  count(spec: string, help: string, get: () => number, set: (n: number) => void, t: OptTraits = {}): this {
    return this.add({ kind: "flag", ...Options.names(spec), help, ...t, apply: (_v, off) => set(off ? 0 : Math.max(get(), 0) + 1) });
  }
  /** -v / -q pair sharing one number. */
  verbosity(get: () => number, set: (n: number) => void): this {
    this.add({ kind: "flag", short: "v", long: "verbose", help: "be more verbose", apply: (_v, off) => set(off ? 0 : get() >= 0 ? get() + 1 : 1) });
    return this.add({ kind: "flag", short: "q", long: "quiet", help: "be more quiet", apply: (_v, off) => set(off ? 0 : get() <= 0 ? get() - 1 : -1) });
  }
  /** Value required. `set` gets null for the negative form. */
  str(spec: string, arg: string, help: string, set: (v: BStr | null) => void, t: OptTraits = {}): this {
    return this.add({ kind: "required", ...Options.names(spec), arg: shownArg(arg), help, ...t, apply: (v, off) => set(off ? null : v) });
  }
  /** Value optional: null when it was left out. */
  opt(spec: string, arg: string, help: string, set: (v: BStr | null, off: boolean, how: Spelled) => void, t: OptTraits = {}): this {
    return this.add({ kind: "optional", ...Options.names(spec), arg: shownArg(arg), help, ...t, apply: set });
  }
  /** Like str, with access to how the option was spelled. */
  call(spec: string, arg: string, help: string, set: (v: BStr, off: boolean, how: Spelled) => void, t: OptTraits = {}): this {
    return this.add({ kind: "required", ...Options.names(spec), arg: shownArg(arg), help, ...t, apply: (v, off, how) => set(v ?? "", off, how) });
  }
  int(spec: string, arg: string, help: string, set: (v: number) => void, t: OptTraits & { unsigned?: boolean; min?: number; max?: number } = {}): this {
    const { unsigned, min, max, ...rest } = t;
    return this.add({
      kind: "required", ...Options.names(spec), arg: shownArg(arg), help, ...rest,
      apply: (v, off, how) => {
        if (off) return set(0);
        set(this.number(v!, how, { unsigned, min, max }));
      },
    });
  }
  /** `--abbrev[=<n>]`: digits of object names, null for as many as it takes, 0 for all of them. */
  abbrev(set: (n: number | null) => void): this {
    return this.opt("abbrev", "n", "use <n> digits to display object names", (v, off, how) => {
      set(off ? 0 : v === null ? null : this.digits(v, how));
    });
  }
  /** `--color[=<when>]`. */
  color(help: string, set: (when: ColorWhen) => void): this {
    return this.opt("color", "when", help, (v, off, how) => {
      const when = off ? "never" : (v ?? "always");
      if (when !== "always" && when !== "auto" && when !== "never") throw this.fail(`${how.described} expects "always", "auto", or "never"`);
      set(when);
    }, { hint: "<when>" });
  }
  /** `-<n>`. */
  num(help: string, set: (n: number) => void): this {
    return this.add({ kind: "number", help, noNeg: true, apply: (v) => set(Number(v)) });
  }
  /** With a description, the usage text lists the subcommand. */
  sub(name: string, run: () => void, help = "", t: OptTraits = {}): this {
    return this.add({ kind: "sub", long: name, help, ...t, apply: run });
  }
  /** Accepted and ignored. */
  noop(spec: string, t: OptTraits = {}): this {
    return this.add({ kind: "flag", ...Options.names(spec), help: "no-op (backward compatibility)", hidden: true, ...t, apply() {} });
  }

  // ---- values

  number(v: BStr, how: Spelled, o: { unsigned?: boolean; min?: number; max?: number } = {}): number {
    const m = /^\s*([+-]?)(0[xX][0-9a-fA-F]+|\d+)([kKmMgG]?)$/.exec(v);
    const unsigned = o.unsigned ?? false;
    if (v === "") throw this.fail(`${how.described} expects a numerical value`);
    if (!m || (unsigned && m[1] === "-")) {
      throw this.fail(`${how.described} expects ${unsigned ? "a non-negative" : "an"} integer value with an optional k/m/g suffix`);
    }
    const unit = { "": 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3 }[m[3]!.toLowerCase()]!;
    const digits = m[2]!;
    const n = (/^0[0-7]+$/.test(digits) ? parseInt(digits, 8) : Number(digits)) * unit * (m[1] === "-" ? -1 : 1);
    const min = o.min ?? (unsigned ? 0 : -(2 ** 31));
    const max = o.max ?? (unsigned ? Number.MAX_SAFE_INTEGER : 2 ** 31 - 1);
    if (n < min || n > max) throw this.fail(`value ${v} for ${how.described} not in range [${min},${max}]`);
    return n;
  }

  /** How many digits of an object name to show; 0 means all. */
  digits(v: BStr, how: Spelled): number {
    const m = /^[ \t\n\r\v\f]*([+-]?\d+)$/.exec(v);
    if (!m) throw this.fail(`${how.described} expects a numerical value`);
    const n = Number(m[1]);
    return n === 0 ? 0 : Math.max(4, n);
  }

  // ---- failing

  /** Print "error: ..." and end with status 129. */
  fail(msg: string): ExitError {
    this.ctx.error(msg);
    return new ExitError(USAGE);
  }
  /** An error that does not end the command by itself. */
  complain(msg: string): void {
    this.ctx.error(msg);
  }
  /** Message plus the usage text. */
  usageError(msg?: string): ExitError {
    if (msg !== undefined) this.ctx.error(msg);
    this.ctx.err(this.usage());
    return new ExitError(USAGE);
  }
  /** "fatal: msg" followed by a blank line and the usage text. */
  usageFatal(msg: string): ExitError {
    this.ctx.err(`fatal: ${msg}\n\n`);
    this.ctx.err(this.usage());
    return new ExitError(USAGE);
  }

  usage(all = false): string {
    let out = "";
    let afterBlank = false;
    this.usageLines.forEach((l, i) => {
      if (afterBlank) {
        out += l === "" ? "\n" : `    ${l}\n`;
        return;
      }
      if (l === "") {
        afterBlank = true;
        out += "\n";
        return;
      }
      const synopsis = l.replace(/^git(?= )/, this.ctx.programName);
      out += (i === 0 ? "usage: " : "   or: ") + synopsis.split("\n").join("\n       ") + "\n";
    });
    let need = true;
    for (const o of this.opts) {
      if ((o.kind === "sub" && !o.help) || (o.hidden && !all && !(o.aliasOf && this.parsed))) continue;
      if (o.kind === "group") {
        out += "\n";
        need = false;
        if (o.help) out += o.help + "\n";
        continue;
      }
      if (need) {
        out += "\n";
        need = false;
      }
      if (o.kind === "text") {
        out += o.help + "\n";
        continue;
      }
      let l = "    ";
      if (o.kind === "sub") {
        out += (l + o.long!).padEnd(OPT_COLUMN) + o.help + "\n";
        continue;
      }
      if (o.kind === "number") l += "-NUM";
      if (o.short) l += o.noDash ? o.short : "-" + o.short;
      if (o.long && o.short) l += ", ";
      const plainNo = o.long?.startsWith("no-") ?? false;
      if (o.long) l += o.noNeg || plainNo ? "--" + o.long : "--[no-]" + o.long;
      if (o.aliasOf && this.parsed) l += " ...";
      else if ((o.hint ?? o.arg) !== undefined) {
        const a = o.hint ?? o.arg;
        l += o.kind === "optional" ? (o.long ? `[=${a}]` : `[${a}]`) : ` ${a}`;
      }
      const [first, ...more] = o.help.split("\n");
      if (first) l = l.length < OPT_COLUMN ? l.padEnd(OPT_COLUMN) : l + "\n" + " ".repeat(OPT_COLUMN);
      out += l + first! + "\n";
      for (const m of more) out += " ".repeat(OPT_COLUMN) + m + "\n";
      const opposite = plainNo && !o.noNeg ? o.long!.slice(3) : null;
      if (opposite !== null && !this.opts.some((x) => x.long === opposite)) out += `    --${opposite}`.padEnd(OPT_COLUMN) + `opposite of --${o.long}\n`;
    }
    return out + "\n";
  }

  /** Names for shell completion. */
  private completion(all: boolean): string {
    const yes: string[] = [];
    const no: string[] = [];
    const tail: string[] = [];
    for (const o of this.opts) {
      if (!o.long || (!all && (o.hidden || o.complete === "never"))) continue;
      if (o.kind === "sub") {
        yes.push(o.long);
        continue;
      }
      const bare = o.kind !== "required" || o.whenLast !== undefined || o.complete === "bare";
      if (!o.aliasOf || all) yes.push(`--${o.long}${bare ? "" : "="}`);
      if (o.noNeg) continue;
      if (o.long.startsWith("no-")) tail.push(`--${o.long.slice(3)}`);
      else no.push(`--no-${o.long}`);
    }
    // Something always stands before the "--", so that a user can see there is more.
    if (!yes.some((x) => x.startsWith("--no-"))) tail.push(...no.splice(0, 1));
    return [...yes, ...tail, ...(no.length ? ["--", ...no] : [])].join(" ") + "\n";
  }

  // ---- parsing

  private noteMode(o: Opt, how: Spelled, v: BStr | null): void {
    if (!o.mode) return;
    const now: Spelled = { ...how, dashed: v !== null && how.dashed.startsWith("--") ? `${how.dashed}=${v}` : how.dashed };
    const had = this.modeUsed.get(o.mode);
    if (had && had.dashed !== now.dashed && !(this.sameMode.get(o.mode) === o)) {
      throw this.fail(`options '${now.dashed}' and '${had.dashed}' cannot be used together`);
    }
    this.modeUsed.set(o.mode, now);
    this.sameMode.set(o.mode, o);
  }
  private readonly sameMode = new Map<string, Opt>();

  /** Whether the command itself speaks from now on; its usage text shows aliases a bit differently. */
  private parsed = false;

  /** Parse and return what is left. */
  parse(args: readonly BStr[], f: ParseFlags = {}): BStr[] {
    const rest = this.take(args, f);
    this.parsed = true;
    return rest;
  }

  /** Show the options, for a command that ends with that. */
  helpFor(f: ParseFlags, all = false): ExitError {
    const text = this.usage(all);
    if (f.help) f.help(text);
    else this.ctx.out(text);
    return new ExitError(0);
  }

  private take(args: readonly BStr[], f: ParseFlags): BStr[] {
    const rest: BStr[] = [];
    const hasSubs = this.opts.some((o) => o.kind === "sub");
    if (args.length === 1 && !f.noHelp) {
      if (isUsageRequest(args)) throw this.helpFor(f, args[0] === "--help-all");
      if (isCompletionRequest(args)) {
        this.ctx.out(this.completion(args[0]!.endsWith("all")));
        throw new ExitError(0);
      }
    }
    let i = 0;
    for (; i < args.length; i++) {
      const a = args[i]!;
      if (a[0] !== "-" || a.length === 1) {
        const nd = a.length === 1 ? this.opts.find((o) => o.noDash && o.short === a) : undefined;
        if (nd) {
          nd.apply(null, false, { described: `switch \`${a}'`, dashed: a });
          continue;
        }
        if (hasSubs) {
          const s = this.opts.find((o) => o.kind === "sub" && o.long === a);
          if (s) {
            s.apply(null, false, { described: a, dashed: a });
            return [...rest, ...args.slice(i + 1)];
          }
          if (!f.subOptional) throw this.usageError(`unknown subcommand: \`${a}'`);
          return [...rest, ...args.slice(i)];
        }
        if (f.stopAtNonOption) break;
        rest.push(a);
        continue;
      }
      if (!f.noHelp && a === "-h" && !this.opts.some((o) => o.short === "h")) throw this.helpFor(f);
      if (a === "--") {
        this.sawDashDash = true;
        if (f.keepDashDash) rest.push(a);
        i++;
        break;
      }
      if (a === "--end-of-options") {
        if (f.keepUnknown) rest.push(a);
        i++;
        break;
      }
      if (!f.noHelp && a === "--help-all") throw this.helpFor(f, true);
      if (a[1] !== "-") {
        const n = this.shorts(a, args, i, f);
        if (n === -2) break;
        if (n < 0) rest.push(this.unread ?? a);
        else i = n;
        continue;
      }
      const n = this.long(a.slice(2), args, i, f);
      if (n === -2) break;
      if (n < 0) {
        if (!f.keepUnknown || (hasSubs && !f.subOptional)) throw this.usageError(`unknown option \`${a.slice(2)}'`);
        if (hasSubs) break;
        rest.push(a);
      } else i = n;
    }
    if (hasSubs && !f.subOptional) throw this.usageError("need a subcommand");
    for (; i < args.length; i++) rest.push(args[i]!);
    return rest;
  }

  /**
   * Handle just `args[i]`, for commands that mix several option tables. Returns
   * the index of the last argument used, or -1 when the option is not known here.
   * With `exact`, long names have to be complete.
   */
  tryOne(args: readonly BStr[], i: number, exact = false): number {
    const a = args[i]!;
    if (a.length < 2 || a[0] !== "-" || a === "--") return -1;
    const n = a[1] === "-" ? this.long(a.slice(2), args, i, { keepUnknown: exact, probe: true }) : this.shorts(a, args, i, { keepUnknown: true, noHelp: true });
    return n;
  }

  /** What is left of bundled switches when the first ones were known. */
  private unread: BStr | null = null;

  /** Bundled switches. Returns the index of the last argument used, -1 when unknown, -2 to stop. */
  private shorts(a: BStr, args: readonly BStr[], i: number, f: ParseFlags): number {
    let at = 1;
    let first = true;
    this.unread = null;
    while (at < a.length) {
      const c = a[at]!;
      const o = this.opts.find((x) => x.short === c && !x.noDash && x.kind !== "sub");
      if (!o) {
        const num = this.opts.find((x) => x.kind === "number");
        const digits = num ? /^\d+/.exec(a.slice(at)) : null;
        if (num && digits) {
          num.apply(digits[0], false, { described: `switch \`${digits[0]}'`, dashed: a });
          at += digits[0].length;
          first = false;
          continue;
        }
        if (first) this.typo(a.slice(1));
        if (c === "h" && !f.noHelp) throw this.helpFor(f);
        if (f.keepUnknown) {
          if (!first) this.unread = "-" + a.slice(at);
          return -1;
        }
        if (c.charCodeAt(0) > 127) throw this.usageError(`unknown non-ascii option in string: \`-${a.slice(at)}'`);
        if (c === "-") throw this.usageError(`unknown option \`${a.slice(at + 1)}'`);
        throw this.usageError(`unknown switch \`${c}'`);
      }
      if (o.stop) return -2;
      const how: Spelled = { described: `switch \`${c}'`, dashed: `-${c}` };
      at++;
      if (o.kind === "flag") {
        if (first && at < a.length) this.typo(a.slice(1));
        first = false;
        this.noteMode(o, how, null);
        o.apply(null, false, how);
        continue;
      }
      let v: BStr | null = at < a.length ? a.slice(at) : null;
      if (o.kind === "required" && v === null) {
        v = args[++i] ?? o.whenLast ?? null;
        if (v === null) throw this.fail(`${how.described} requires a value`);
      }
      this.noteMode(o, how, v);
      o.apply(v, false, how);
      return i;
    }
    return i;
  }

  private typo(word: BStr): void {
    if (word.length < 3) return;
    if (word.startsWith("no-") || this.opts.some((o) => o.long?.startsWith(word) && o.kind !== "sub")) {
      throw this.fail(`did you mean \`--${word}\` (with two dashes)?`);
    }
  }

  private long(body: BStr, args: readonly BStr[], i: number, f: ParseFlags): number {
    const eq = body.indexOf("=");
    const name = eq < 0 ? body : body.slice(0, eq);
    const inline = eq < 0 ? null : body.slice(eq + 1);
    type Match = { o: Opt; off: boolean };
    let hit: Match | null = null;
    let prev: Match | null = null;
    let last: Match | null = null;
    const canon = (m: Match): string => `${m.off}:${m.o.aliasOf ?? m.o.long}`;
    outer: for (const o of this.opts) {
      if (!o.long || o.kind === "sub") continue;
      // Every form this option answers to: itself, and its opposite.
      const forms: [string, boolean][] = [[o.long, false]];
      if (!o.noNeg) {
        forms.push([`no-${o.long}`, true]);
        if (o.long.startsWith("no-")) forms.push([o.long.slice(3), true]);
      }
      for (const [form, off] of forms) {
        if (form === name) {
          hit = { o, off };
          break outer;
        }
        if (name === "" ? off || body === "" : !form.startsWith(name)) continue;
        const m = { o, off };
        if (last && canon(last) === canon(m)) continue;
        prev = last;
        last = m;
      }
    }
    if (!hit && last && !f.keepUnknown) {
      if (/^(1|true|yes|on)$/i.test(this.ctx.env["GIT_TEST_DISALLOW_ABBREVIATED_OPTIONS"] ?? "")) {
        throw fatal(`disallowed abbreviated or ambiguous option '${body}'`);
      }
      const show = (m: Match): string => `--${m.off ? "no-" : ""}${m.o.long}`;
      if (prev) throw this.usageError(`ambiguous option: ${body} (could be ${show(prev)} or ${show(last)})`);
      hit = last;
    }
    if (!hit) return -1;
    const { o, off } = hit;
    if (o.stop) return -2;
    const how: Spelled = { described: `option \`${off ? "no-" : ""}${o.long}'`, dashed: `--${off ? "no-" : ""}${o.long}` };
    if (off || o.kind === "flag") {
      if (inline !== null) throw this.fail(`${how.described} takes no value`);
      this.noteMode(o, how, null);
      o.apply(null, off, how);
      return i;
    }
    let v = inline;
    if (v === null && o.kind === "required") {
      v = args[++i] ?? o.whenLast ?? null;
      if (v === null) throw this.fail(`${how.described} requires a value`);
    }
    this.noteMode(o, how, v);
    o.apply(v, false, how);
    return i;
  }

  /** Refuse two options given together. */
  exclusive(...pairs: [on: boolean, name: string][]): void {
    const used = pairs.filter(([on]) => on).map(([, n]) => n);
    if (used.length < 2) return;
    if (used.length === 2) throw fatal(`options '${used[0]}' and '${used[1]}' cannot be used together`);
    throw fatal(`options ${used.slice(0, -1).map((u) => `'${u}'`).join(", ")}, and '${used[used.length - 1]}' cannot be used together`);
  }
}

/** Hints are put in brackets, except when they already describe a choice. */
const shownArg = (arg: string): string => (/[()<>[\]|]|^\.{3}$/.test(arg) ? arg : `<${arg}>`);

/** Only the usage is wanted, which works even when the configuration is broken. */
export function isUsageRequest(args: readonly BStr[]): boolean {
  return args.length === 1 && (args[0] === "-h" || args[0] === "--help-all");
}

/** Shell completion wants to know the options. */
export function isCompletionRequest(args: readonly BStr[]): boolean {
  return args.length === 1 && args[0]!.startsWith("--git-completion-helper");
}

export { ExitError, GitError };
