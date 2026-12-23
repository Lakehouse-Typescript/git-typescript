import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import type { Repository } from "../repository.js";
import { superprojectWorkTree } from "../submodule/superproject.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { quotePath } from "../util/quote.js";
import { structure, type StructureFormat } from "./repo-structure.js";
import { PathPrinter } from "./rev-parse-paths.js";

const INFO = ["git repo info [--format=(lines|nul) | -z] [--all | <key>...]", "git repo info --keys [--format=(lines|nul) | -z]"];
const STRUCTURE = ["git repo structure [--format=(table|lines|nul) | -z]"];

export function repo(c: Invocation): number | void {
  let action: ((c: Invocation, args: BStr[]) => number | void) | null = null;
  const o = new Options(c.ctx, [...INFO, ...STRUCTURE]);
  o.sub("info", () => (action = info));
  o.sub("structure", () => (action = report));
  const rest = o.parse(c.args);
  if (!action) throw o.usageError("need a subcommand");
  return (action as (c: Invocation, args: BStr[]) => number | void)(c, rest);
}

const FORMATS: readonly string[] = ["table", "lines", "nul"];

function formatOption(o: Options, set: (f: StructureFormat) => void): void {
  o.str("format", "format", "output format", (v) => {
    if (!FORMATS.includes(v!)) throw fatal(`invalid format '${v}'`, "INVALID_ARGUMENT");
    set(v as StructureFormat);
  }, { noNeg: true });
  o.flag("z", "synonym for --format=nul", () => set("nul"));
}

function report(c: Invocation, args: BStr[]): number | void {
  let format: StructureFormat = "table";
  let progress = c.ctx.stderr.isTTY;
  const o = new Options(c.ctx, STRUCTURE);
  formatOption(o, (f) => (format = f));
  o.bool("progress", "show progress", (v) => (progress = v));
  if (o.parse(args).length) {
    c.ctx.err("usage: too many arguments\n");
    return 129;
  }
  structure(c.repo, format, progress);
}

// ---- single facts

function paths(field: string, find: (repo: Repository) => BStr | null): [string, (repo: Repository) => BStr][] {
  return (["absolute", "relative"] as const).map((format) => [
    `path.${field}.${format}`,
    (repo) => {
      const path = find(repo);
      const p = new PathPrinter(repo);
      p.format = format;
      return path === null ? "" : p.print(path, path);
    },
  ]);
}

const FACTS = new Map<string, (repo: Repository) => BStr>([
  ["layout.bare", (r) => String(r.bare)],
  ["layout.shallow", (r) => String(r.shallow.size > 0)],
  ["object.format", (r) => r.algo.name],
  ["objects.storageFormat", () => "files"],
  ...paths("commondir", (r) => r.commonDir),
  ...paths("gitdir", (r) => r.gitDir),
  ...paths("index", (r) => r.indexPath),
  ["path.prefix", (r) => r.prefix],
  ...paths("superprojectworkingtree", superprojectWorkTree),
  ...paths("workingtree", (r) => r.workTree),
  ["references.storageFormat", (r) => r.layout.refFormat],
]);

function info(c: Invocation, args: BStr[]): number {
  const { ctx } = c;
  let format: StructureFormat = "lines";
  let all = false;
  let keys = false;
  const o = new Options(ctx, INFO);
  formatOption(o, (f) => (format = f));
  o.bool("all", "print all keys/values", (v) => (all = v));
  o.bool("keys", "show keys", (v) => (keys = v));
  const wanted = o.parse(args);
  const nul = (format as StructureFormat) === "nul";
  const table = (format as StructureFormat) === "table";
  if (keys) {
    if (all || wanted.length) throw fatal("--keys cannot be used with a <key> or --all", "INVALID_ARGUMENT");
    if (table) throw fatal("--keys can only be used with --format=lines or --format=nul", "INVALID_ARGUMENT");
    for (const k of FACTS.keys()) ctx.out(k + (nul ? "\0" : "\n"));
    return 0;
  }
  if (table) throw fatal("unsupported output format", "INVALID_ARGUMENT");
  if (all && wanted.length) throw fatal("--all and <key> cannot be used together", "INVALID_ARGUMENT");
  const quoteHigh = c.repo.config.bool("core.quotepath", true);
  let known = true;
  for (const k of all ? FACTS.keys() : wanted) {
    const find = FACTS.get(k);
    if (find) {
      const v = find(c.repo);
      ctx.out(nul ? `${k}\n${v}\0` : `${k}=${quotePath(v, quoteHigh)}\n`);
    } else {
      ctx.error(`key '${k}' not found`);
      known = false;
    }
  }
  return known ? 0 : 255;
}
