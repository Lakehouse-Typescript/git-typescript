import type { Context } from "../context.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { shQuote } from "../util/quote.js";
import { Options, type OptTraits } from "./options.js";

/** Option parsing for shell scripts: a description of options as text, and arguments made regular by it. */

export interface ParseoptFlags {
  keepDashDash?: boolean;
  stopAtNonOption?: boolean;
  /** Long names and values in the same word, as far as possible. */
  stuckLong?: boolean;
}

/** The arguments as a `set --` command for the shell, or the usage text as one that prints it. */
export function regularArguments(ctx: Context, spec: BStr, args: readonly BStr[], f: ParseoptFlags): BStr {
  let out = "set --";
  const p = declare(ctx, spec, (short, long, value, off) => {
    if (off) out += ` --no-${long}`;
    else if (long !== undefined && (f.stuckLong || short === undefined)) out += ` --${long}${value === null ? "" : (f.stuckLong ? "=" : " ") + shQuote(value)}`;
    else out += ` -${short}${value === null ? "" : (f.stuckLong ? "" : " ") + shQuote(value)}`;
  });
  const help = (usage: BStr): BStr => `cat <<\\EOF\n${usage}EOF\nexit 0\n`;
  // On its own it asks for help even where the script has an option of that name.
  if (args.length === 1 && (args[0] === "-h" || args[0] === "--help")) return help(p.usage(false));
  const rest = p.parse(args, {
    keepDashDash: f.keepDashDash ?? false,
    stopAtNonOption: f.stopAtNonOption ?? false,
    help: (usage) => ctx.out(help(usage)),
  });
  return `${out} --${rest.map((r) => " " + shQuote(r)).join("")}\n`;
}

type Seen = (short: string | undefined, long: string | undefined, value: BStr | null, off: boolean) => void;

function declare(ctx: Context, spec: BStr, seen: Seen): Options {
  const lines = spec.replace(/\n$/, "").split("\n").map((l) => l.replace(/\r$/, ""));
  const end = lines.indexOf("--");
  if (end < 0) throw fatal("premature end of input", "INVALID_ARGUMENT");
  if (end === 0) throw fatal("no usage string given before the `--' separator", "INVALID_ARGUMENT");
  const p = new Options(ctx, lines.slice(0, end));
  for (const l of lines.slice(end + 1)) {
    if (l === "") continue;
    const m = /^(\S+)\s([^]*)$/.exec(l);
    if (!m) {
      p.group(l.replace(/^\s+/, ""));
      continue;
    }
    const [, word = "", rest = ""] = m;
    const at = word.search(/[*=?!]/);
    const name = at < 0 ? word : word.slice(0, at);
    if (name === "") throw fatal("missing opt-spec before option flags", "INVALID_ARGUMENT");
    const [, flags = "", hint = ""] = /^([*=?!]*)([^]*)$/.exec(at < 0 ? "" : word.slice(at))!;
    const short = name.length === 1 ? name : name[1] === "," ? name[0] : undefined;
    const long = name.length === 1 ? undefined : name[1] === "," ? name.slice(2) : name;
    const traits: OptTraits = { hidden: flags.includes("*"), noNeg: flags.includes("!"), hint: hint === "" ? "..." : /[()<>[\]|]/.test(hint) ? hint : `<${hint}>` };
    const help = rest.replace(/^\s+/, "");
    const apply = (v: BStr | null, off: boolean): void => seen(short, long, v, off);
    if (flags.includes("?")) p.opt(name, "", help, apply, traits);
    else if (flags.includes("=")) p.call(name, "", help, (v, off) => apply(off ? null : v, off), traits);
    else p.bool(name, help, (on) => apply(null, !on), { hidden: traits.hidden ?? false, noNeg: traits.noNeg ?? false });
  }
  return p;
}
