import type { Context } from "../context.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { badVariable, type Config, type ConfigEntry, entryColor, entryInt, entrySize, missingValue, parseBool } from "./config.js";
import { settingNames } from "./names.js";

type Check = (e: ConfigEntry, ctx: Context) => void;

const value = (e: ConfigEntry): BStr => {
  if (e.value === null) throw missingValue(e);
  return e.value;
};
/** A yes or no, or one of some words. */
const flag = (...words: BStr[]): Check => (e) => {
  if (parseBool(e.value) === null && !words.includes(e.value!.toLowerCase())) throw fatal(`bad boolean config value '${e.value}' for '${e.key}'`, "CONFIG_INVALID");
};
const oneOf = (complaint: (e: ConfigEntry) => string, ...words: BStr[]): Check => (e) => {
  if (!words.includes(value(e))) throw badVariable(e, complaint(e));
};
const text: Check = (e) => void value(e);
const filled: Check = (e) => {
  if (value(e) === "") throw badVariable(e, `${e.key} must have at least one character`);
};
const number: Check = (e) => void entryInt(e, (n) => Math.abs(n) < 2 ** 31);
const size: Check = (e) => void entrySize(e);
const pathLimit: Check = (e) => {
  if (entrySize(e) >= 2 ** 31) throw badVariable(e, `value for '${e.key}' exceeds maximum of ${2 ** 31 - 1}`);
};
const level: Check = (e) => {
  const n = entryInt(e);
  if (n < -1 || n > 9) throw fatal(`bad zlib compression level ${n}`, "CONFIG_INVALID");
};
const abbrev: Check = (e) => {
  const v = value(e);
  if (v.toLowerCase() === "auto" || (!/^\d/.test(v) && parseBool(v) === false)) return;
  const n = entryInt(e, (x) => Math.abs(x) < 2 ** 31);
  if (n < 4) throw badVariable(e, `abbrev length out of range: ${n}`);
};

const SYNCED = ["loose-object", "pack", "pack-metadata", "commit-graph", "index", "reference", "objects", "derived-metadata", "committed", "added", "all", "none"];
const synced: Check = (e, ctx) => {
  for (const part of value(e).split(/[, ]+/)) {
    const name = part.replace(/^-/, "");
    if (name && !SYNCED.includes(name)) ctx.warning(`ignoring unknown core.fsync component '${name}'`);
  }
};

/** Settings that matter to every command. */
const CHECKS: Record<string, Check> = {
  "branch.autosetupmerge": flag("always", "inherit", "simple"),
  "branch.autosetuprebase": oneOf(() => "malformed value for branch.autosetuprebase", "never", "local", "remote", "always"),
  "color.advice": flag("always", "never", "auto"),
  "color.advice.hint": (e) => void entryColor(e),
  "color.pager": flag(),
  "core.abbrev": abbrev,
  "core.attributesfile": text,
  "core.autocrlf": flag("input"),
  "core.bare": flag(),
  "core.checkstat": (e) => {
    if (!/^(default|minimal)$/i.test(value(e))) throw badVariable(e, `invalid value for 'core.checkstat': '${e.value}'`);
  },
  "core.commentchar": filled,
  "core.commentstring": filled,
  "core.compression": level,
  "core.createobject": (e) => {
    if (!["rename", "link"].includes(value(e))) throw fatal(`invalid mode for object creation: ${e.value}`, "CONFIG_INVALID");
  },
  "core.deltabasecachelimit": size,
  "core.disambiguate": oneOf((e) => `unknown hint type for 'core.disambiguate': ${e.value}`, "none", "commit", "committish", "tree", "treeish", "blob"),
  "core.editor": text,
  "core.excludesfile": text,
  "core.filemode": flag(),
  "core.fsync": synced,
  "core.fsyncmethod": (e, ctx) => {
    if (!["fsync", "writeout-only", "batch"].includes(value(e))) ctx.warning(`ignoring unknown core.fsyncMethod value '${e.value}'`);
  },
  "core.fsyncobjectfiles": (e, ctx) => {
    ctx.warning("core.fsyncObjectFiles is deprecated; use core.fsync instead");
    flag()(e, ctx);
  },
  "core.ignorecase": flag(),
  "core.ignorestat": flag(),
  "core.lockfilepid": flag(),
  "core.loosecompression": level,
  "core.maxtreedepth": number,
  "core.packedgitlimit": size,
  "core.packedgitwindowsize": size,
  "core.precomposeunicode": flag(),
  "core.protecthfs": flag(),
  "core.protectntfs": flag(),
  "core.quotepath": flag(),
  "core.safecrlf": flag("warn"),
  "core.sparsecheckout": flag(),
  "core.sparsecheckoutcone": flag(),
  "core.symlinks": flag(),
  "core.trustctime": flag(),
  "core.usenanosec": flag(),
  "core.usereplacerefs": flag(),
  "index.maxpathlen": pathLimit,
  "push.default": (e, ctx) => {
    if (["nothing", "matching", "simple", "upstream", "tracking", "current"].includes(value(e))) return;
    ctx.error(`malformed value for push.default: ${e.value}`);
    throw badVariable(e, "must be one of nothing, matching, simple, upstream or current");
  },
  "user.email": text,
  "user.name": text,
  "user.useconfigonly": flag(),
};

/** Complain about settings with impossible values before anything depends on them. */
export function checkSettings(ctx: Context, config: Config): void {
  for (const e of config.entries) {
    if (Object.hasOwn(CHECKS, e.key)) CHECKS[e.key]!(e, ctx);
    else if (e.key.startsWith("advice.") && parseBool(e.value) === null && settingNames().some((n) => n.toLowerCase() === e.key)) flag()(e, ctx);
  }
}
