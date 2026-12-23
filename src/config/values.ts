import type { Context } from "../context.js";
import type { BStr } from "../util/bytes.js";
import { parseColor } from "../util/color.js";
import { parseExpiry } from "../util/date.js";
import { fatal, GitError } from "../util/errors.js";
import { resolve } from "../util/paths.js";
import { badLine, entryInt, expandUser, integerText, isInt32, parseBool, parseInteger, type ConfigEntry } from "./config.js";

/** Showing and storing settings as values of a type. */

const TYPES = ["bool", "int", "bool-or-int", "bool-or-str", "path", "expiry-date", "color"] as const;
export type ValueType = (typeof TYPES)[number];

export function valueType(name: BStr): ValueType {
  const t = TYPES.find((x) => x === name);
  if (!t) throw fatal(`unrecognized --type argument, ${name}`, "INVALID_ARGUMENT");
  return t;
}

function smallInt(v: BStr): number | null {
  const n = parseInteger(v);
  return typeof n === "number" && isInt32(n) ? n : null;
}

/** The value in its canonical form; null for an optional path that is not there. Relative ones start from `base`. */
export function showValue(ctx: Context, e: ConfigEntry, type: ValueType | null, base = ctx.cwd): BStr | null {
  const { value: v } = e;
  switch (type) {
    case null:
      return v ?? "";
    case "bool": {
      const b = parseBool(v);
      if (b === null) throw new GitError("CONFIG_INVALID", `bad boolean config value '${v}' for '${e.key}'`);
      return String(b);
    }
    case "int":
      entryInt(e);
      return integerText(e.value!);
    case "bool-or-int":
      if (v !== null && smallInt(v) !== null) return String(smallInt(v));
      return String(parseBool(v) ?? entryInt(e, isInt32));
    case "bool-or-str":
      return String(parseBool(v) ?? v);
  }
  if (v === null) throw badLine(e, `missing value for '${e.key}'`);
  if (type === "path") {
    if (!v.startsWith(":(optional)")) return expandUser(v, ctx);
    const p = expandUser(v.slice(11), ctx);
    return ctx.fs.stat(resolve(base, p)) ? p : null;
  }
  if (type === "color") {
    const c = parseColor(v);
    if (c === null) throw badLine(e, `invalid color value: ${v}`);
    return c;
  }
  const t = parseExpiry(v, ctx.clock);
  if (t === null) throw badLine(e, `'${v}' for '${e.key}' is not a valid timestamp`);
  return t === Infinity ? "18446744073709551615" : String(t);
}

/** What to write to a file for a value given by the user. */
export function storeValue(key: BStr, v: BStr, type: ValueType | null): BStr {
  const number = (small = false): BStr => {
    let n = parseInteger(v);
    if (small && typeof n === "number" && !isInt32(n)) n = "out of range";
    if (typeof n === "string") throw fatal(`bad numeric config value '${v}' for '${key}': ${n}`, "CONFIG_INVALID");
    return integerText(v);
  };
  switch (type) {
    case "int":
      return number();
    case "bool": {
      const b = parseBool(v);
      if (b === null) throw fatal(`bad boolean config value '${v}' for '${key}'`, "CONFIG_INVALID");
      return String(b);
    }
    case "bool-or-int":
      return smallInt(v) !== null ? number() : String(parseBool(v) ?? number(true));
    case "bool-or-str":
      return String(parseBool(v) ?? v);
    case "color":
      if (parseColor(v) === null) throw new GitError("CONFIG_INVALID", `cannot parse color '${v}'`, { detail: `invalid color value: ${v}` });
      return v;
    default:
      return v;
  }
}
