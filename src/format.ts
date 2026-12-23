import { ConfigSyntaxError, parseBool, parseConfig, parseInteger, type RawEntry } from "./config/config.js";
import type { Context } from "./context.js";
import { hashAlgo, SHA1, type HashAlgo } from "./objects/hash.js";
import type { BStr } from "./util/bytes.js";
import { fatal } from "./util/errors.js";
import { readText } from "./util/fsutil.js";

/** The part of a repository's configuration that says how to read the rest of it. */

export type RefFormat = "files" | "reftable";

/** Where refs or objects are kept: a format name, or "name://payload". */
export interface StorageUri<N extends string = string> {
  name: N;
  payload: BStr | null;
}

function parseUri<N extends string>(v: BStr, known: readonly N[]): StorageUri<N> | null {
  const at = v.indexOf("://");
  const name = known.find((k) => k === (at < 0 ? v : v.slice(0, at)));
  if (!name) return null;
  return { name, payload: at < 0 || at + 3 === v.length ? null : v.slice(at + 3) };
}
export const parseRefStorage = (v: BStr): StorageUri<RefFormat> | null => parseUri(v, ["files", "reftable"]);
export const parseObjectStorage = (v: BStr): StorageUri<"files"> | null => parseUri(v, ["files"]);
export const storageText = (u: StorageUri): BStr => (u.payload === null ? u.name : `${u.name}://${u.payload}`);

export interface RepositoryFormat {
  version: number;
  /** The version is written down, so this is more than an empty directory. */
  settled: boolean;
  extensions: Map<BStr, BStr | null>;
  bare: boolean | null;
  workTree: BStr | null;
  algo: HashAlgo;
  refs: StorageUri<RefFormat>;
  objects: StorageUri<"files">;
  /** Why this repository cannot be used, if it cannot. */
  problem: string | null;
}

export function newFormat(): RepositoryFormat {
  return {
    version: 0,
    settled: false,
    extensions: new Map(),
    bare: null,
    workTree: null,
    algo: SHA1,
    refs: { name: "files", payload: null },
    objects: { name: "files", payload: null },
    problem: null,
  };
}

/** Extensions understood in any repository, and those that need version 1. */
const ANY_VERSION = new Set(["noop", "preciousobjects", "partialclone", "worktreeconfig"]);
const VERSION_1 = new Set(["noop-v1", "objectformat", "compatobjectformat", "refstorage", "relativeworktrees", "submodulepathconfig", "objectstorage"]);
const BOOLEAN = new Set(["preciousobjects", "worktreeconfig", "relativeworktrees", "submodulepathconfig"]);

function readEntries(ctx: Context, path: BStr, shown: BStr): RawEntry[] | null {
  const text = readText(ctx.fs, path);
  if (text === null) return null;
  try {
    return parseConfig(text);
  } catch (e) {
    if (e instanceof ConfigSyntaxError) throw fatal(`bad config line ${e.line} in file ${shown}`, "CONFIG_INVALID");
    throw e;
  }
}

/** Read `<commonDir>/config`; `shown` is that path as the user knows it. */
export function readFormat(ctx: Context, commonDir: BStr, gitDir: BStr, shown: BStr): RepositoryFormat {
  const f = newFormat();
  const entries = readEntries(ctx, commonDir + "/config", shown);
  if (entries === null) return f;

  const refuse = (e: RawEntry, why: string): never => {
    ctx.error(why);
    throw fatal(`bad config line ${e.line} in file ${shown}`, "CONFIG_INVALID");
  };
  const text = (e: RawEntry): BStr => e.value ?? refuse(e, `missing value for '${e.key}'`);
  const known = <T>(e: RawEntry, v: T | null): T => v ?? refuse(e, `invalid value for '${e.key}': '${e.value}'`);
  const bool = (e: RawEntry): boolean => {
    const b = parseBool(e.value);
    if (b === null) throw fatal(`bad boolean config value '${e.value}' for '${e.key}'`, "CONFIG_INVALID");
    return b;
  };

  const place = (e: RawEntry): boolean => {
    if (e.key === "core.bare") f.bare = bool(e);
    else if (e.key === "core.worktree") f.workTree = text(e);
    else return false;
    return true;
  };
  for (const e of entries) {
    if (place(e)) continue;
    if (e.key === "core.repositoryformatversion") {
      const n = parseInteger(e.value ?? "");
      if (typeof n === "string") throw fatal(`bad numeric config value '${e.value ?? ""}' for '${e.key}' in file ${shown}: ${n}`, "CONFIG_INVALID");
      f.version = n;
      f.settled = true;
    } else if (e.key.startsWith("extensions.")) {
      const x = e.key.slice(11);
      if (x === "objectformat") f.algo = known(e, hashAlgo(text(e)));
      else if (x === "refstorage") f.refs = known(e, parseRefStorage(text(e)));
      else if (x === "objectstorage") f.objects = known(e, parseObjectStorage(text(e)));
      else if (x === "compatobjectformat") known(e, hashAlgo(text(e)));
      else if (x === "partialclone") text(e);
      else if (BOOLEAN.has(x)) bool(e);
      f.extensions.set(x, e.value);
    }
  }
  f.problem = findProblem(f);
  if (f.problem === null && f.version >= 1 && f.extensions.has("compatobjectformat")) f.problem = "compatibility hash algorithm support requires Rust";

  if (hasWorktreeConfig(f)) for (const e of readEntries(ctx, gitDir + "/config.worktree", gitDir + "/config.worktree") ?? []) place(e);
  return f;
}

export function hasWorktreeConfig(f: { extensions: Map<BStr, BStr | null> }): boolean {
  const v = f.extensions.get("worktreeconfig");
  return v !== undefined && parseBool(v) === true;
}

function findProblem(f: RepositoryFormat): string | null {
  if (f.version > 1) return `Expected git repo version <= 1, found ${f.version}`;
  const names = [...f.extensions.keys()];
  const many = (l: BStr[]): string => (l.length > 1 ? "s" : "");
  const list = (l: BStr[]): string => l.map((x) => `\n\t${x}`).join("");
  if (f.version === 1) {
    const unknown = names.filter((x) => !ANY_VERSION.has(x) && !VERSION_1.has(x));
    if (unknown.length) return `unknown repository extension${many(unknown)} found:${list(unknown)}`;
  } else if (f.version === 0 && f.settled) {
    const early = names.filter((x) => VERSION_1.has(x));
    if (early.length) return `repo version is 0, but v1-only extension${many(early)} found:${list(early)}`;
  }
  return null;
}

/** GIT_REF_STORAGE_FORMAT and GIT_OBJECT_STORAGE_FORMAT win over what the repository says. */
export function applyStorageEnv(ctx: Context, f: RepositoryFormat): void {
  const refs = ctx.env["GIT_REF_STORAGE_FORMAT"] ?? ctx.env["GIT_REFERENCE_BACKEND"];
  if (refs !== undefined) {
    const u = parseRefStorage(refs);
    if (!u) throw fatal(`unknown ref storage format: '${refs}'`, "CONFIG_INVALID");
    f.refs = u;
  }
  const objects = ctx.env["GIT_OBJECT_STORAGE_FORMAT"];
  if (objects !== undefined) {
    const u = parseObjectStorage(objects);
    if (!u) throw fatal(`unknown object storage format: '${objects}'`, "CONFIG_INVALID");
    f.objects = u;
  }
}

