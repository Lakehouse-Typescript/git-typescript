import type { Context } from "../context.js";
import type { BStr } from "../util/bytes.js";
import { ExitError } from "../util/errors.js";
import { STRATEGIES } from "./strategies.js";

/** Strategies the user adds as programs called git-merge-<name>. */

const PREFIX = "git-merge-";
/** Programs with such names that are no strategies. */
const OTHERS = new Set(["base", "file", "index", "one-file", "tree", "msg", "recursive-ours", "recursive-theirs"]);

function customStrategies(ctx: Context): BStr[] {
  const names = new Set<BStr>();
  for (const dir of (ctx.env["PATH"] ?? "").split(":")) {
    if (dir === "") continue;
    let files: BStr[];
    try {
      files = ctx.fs.readdir(dir).map((e) => e.name);
    } catch {
      continue;
    }
    for (const f of files) {
      const name = f.slice(PREFIX.length);
      if (f.startsWith(PREFIX) && !OTHERS.has(name) && !STRATEGIES[name] && ((ctx.fs.stat(`${dir}/${f}`)?.mode ?? 0) & 0o111) !== 0) names.add(name);
    }
  }
  return [...names].sort();
}

export const isStrategy = (ctx: Context, name: BStr): boolean => STRATEGIES[name] !== undefined || customStrategies(ctx).includes(name);

export function unknownStrategy(ctx: Context, name: BStr): ExitError {
  const known = Object.keys(STRATEGIES).filter((s) => s !== "ort");
  const own = customStrategies(ctx);
  ctx.err(`Could not find merge strategy '${name}'.\nAvailable strategies are: ${known.join(" ")}.\n`);
  if (own.length) ctx.err(`Available custom strategies are: ${own.join(" ")}.\n`);
  ctx.because("INVALID_ARGUMENT");
  return new ExitError(1);
}
