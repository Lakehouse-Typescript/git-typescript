import type { Context } from "../context.js";
import { fatal } from "../util/errors.js";
import { color, flag, number, oneOf, size, text, value, type Check } from "./checks.js";
import { LENIENT, OF_COMMANDS } from "./command-checks.js";
import { badVariable, type Config, entryInt, entrySize, parseBool } from "./config.js";
import { settingNames } from "./names.js";

const filled: Check = (e) => {
  if (value(e) === "") throw badVariable(e, `${e.key} must have at least one character`);
};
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

/** Settings that matter to nearly every command. */
const CHECKS: Record<string, Check> = {
  "attr.tree": text,
  "author.email": text,
  "author.name": text,
  "branch.autosetupmerge": flag("always", "inherit", "simple"),
  "branch.autosetuprebase": oneOf(() => "malformed value for branch.autosetuprebase", "never", "local", "remote", "always"),
  "color.advice": flag("always", "never", "auto"),
  "color.advice.hint": color,
  "color.pager": flag(),
  "committer.email": text,
  "committer.name": text,
  "core.abbrev": abbrev,
  "core.askpass": text,
  "core.attributesfile": text,
  "core.autocrlf": flag("input"),
  "core.bare": flag(),
  "core.checkroundtripencoding": text,
  "core.checkstat": (e) => {
    if (!/^(default|minimal)$/i.test(value(e))) throw badVariable(e, `invalid value for 'core.checkstat': '${e.value}'`);
  },
  "core.commentchar": filled,
  "core.commentstring": filled,
  "core.compression": level,
  "core.createobject": (e) => {
    if (!["rename", "link"].includes(value(e))) throw fatal(`invalid mode for object creation: ${e.value}`, "CONFIG_INVALID");
  },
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
  "core.whitespace": text,
  "i18n.commitencoding": text,
  "i18n.logoutputencoding": text,
  "index.maxpathlen": pathLimit,
  "pack.compression": level,
  "pack.packsizelimit": size,
  "push.default": (e, ctx) => {
    if (["nothing", "matching", "simple", "upstream", "tracking", "current"].includes(value(e))) return;
    ctx.error(`malformed value for push.default: ${e.value}`);
    throw badVariable(e, "must be one of nothing, matching, simple, upstream or current");
  },
  "sparse.expectfilesoutsideofpatterns": flag(),
  "user.email": text,
  "user.name": text,
  "user.useconfigonly": flag(),
};

const NEGOTIATION = ["skipping", "noop", "consecutive", "default"];
/** Settings about how objects and the index are kept. They matter once a command reads from there. */
const STORAGE: Record<string, Check> = {
  "commitgraph.changedpathsversion": number,
  "commitgraph.generationversion": number,
  "commitgraph.readchangedpaths": flag(),
  "core.commitgraph": flag(),
  "core.deltabasecachelimit": size,
  "core.maxtreedepth": number,
  "core.multipackindex": flag(),
  "core.packedgitlimit": size,
  "core.packedgitwindowsize": size,
  "core.untrackedcache": text,
  "core.usereplacerefs": flag(),
  "feature.experimental": flag(),
  "feature.manyfiles": flag(),
  "fetch.negotiationalgorithm": (e) => {
    if (!NEGOTIATION.includes(value(e).toLowerCase())) throw fatal(`unknown fetch negotiation algorithm '${e.value}'`, "CONFIG_INVALID");
  },
  "fetch.writecommitgraph": flag(),
  "gc.writecommitgraph": flag(),
  "index.skiphash": flag(),
  "index.sparse": flag(),
  "index.version": number,
  "pack.readreverseindex": flag(),
  "pack.usebitmapboundarytraversal": flag(),
  "pack.usepathwalk": flag(),
  "pack.usesparse": flag(),
};

/** The names in the table have a star for a part that the user chooses. */
function checkEach(ctx: Context, config: Config, checks: Record<string, Check>): void {
  for (const e of config.entries) {
    const name = e.key.replace(/^([^.]+)\.[^]*\.([^.]+)$/, "$1.*.$2");
    const check = Object.hasOwn(checks, e.key) ? checks[e.key] : Object.hasOwn(checks, name) ? checks[name] : undefined;
    check?.(e, ctx);
  }
}

export function checkStorageSettings(ctx: Context, config: Config): void {
  checkEach(ctx, config, STORAGE);
}

/** Complain about settings with impossible values before anything depends on them. */
export function checkSettings(ctx: Context, config: Config, command = ""): void {
  if (LENIENT.has(command)) return;
  for (const [commands, checks] of OF_COMMANDS) if (commands.split(" ").includes(command)) checkEach(ctx, config, checks);
  for (const e of config.entries) {
    if (Object.hasOwn(CHECKS, e.key)) CHECKS[e.key]!(e, ctx);
    else if (e.key.startsWith("advice.") && parseBool(e.value) === null && settingNames().some((n) => n.toLowerCase() === e.key)) flag()(e, ctx);
  }
}
