import { Options } from "../cli/options.js";
import type { Context } from "../context.js";
import { isReg } from "../platform/types.js";
import { unbin, type BStr } from "../util/bytes.js";
import { approxidate } from "../util/date.js";
import { fatal } from "../util/errors.js";
import { basename } from "../util/paths.js";
import { unquoteC } from "../util/quote.js";
import { MODE_EXEC, MODE_FILE } from "../objects/tree.js";

export const ARCHIVE_USAGE = [
  "git archive [<options>] <tree-ish> [<path>...]",
  "git archive --list",
  "git archive --remote <repo> [--exec <cmd>] [<options>] <tree-ish> [<path>...]",
  "git archive --remote <repo> [--exec <cmd>] --list",
];

/** A file that is not in the tree. */
export interface ExtraFile {
  path: BStr;
  /** Its own name, when it was read from disk. */
  source: BStr | null;
  mode: number;
  content: Uint8Array;
}

export interface ArchiveArguments {
  format: BStr | null;
  prefix: BStr;
  extra: ExtraFile[];
  worktreeAttributes: boolean;
  verbose: boolean;
  time: number | null;
  /** -1 when none was given. */
  level: number;
  list: boolean;
  treeish: BStr;
  paths: BStr[];
}

/** The options that both sides of a remote archive know. */
export function parseArchiveArguments(ctx: Context, args: readonly BStr[], remote: boolean): ArchiveArguments {
  const a: ArchiveArguments = { format: null, prefix: "", extra: [], worktreeAttributes: false, verbose: false, time: null, level: -1, list: false, treeish: "", paths: [] };
  let extra: ({ prefix: BStr; name: BStr } | ExtraFile)[] = [];
  let output: BStr | null = null;
  let elsewhere: BStr | null = null;
  let program: BStr | null = null;
  const o = new Options(ctx, ARCHIVE_USAGE);
  o.group();
  o.str("format", "fmt", "archive format", (v) => (a.format = v));
  o.str("prefix", "prefix", "prepend prefix to each pathname in the archive", (v) => (a.prefix = v ?? ""));
  o.str("add-file", "file", "add untracked file to archive", (v) => {
    if (v === null) extra = [];
    else extra.push({ prefix: a.prefix, name: v });
  });
  o.str("add-virtual-file", "path:content", "add untracked file to archive", (v) => {
    if (v === null) extra = [];
    else extra.push(virtualFile(v));
  });
  o.str("o,output", "file", "write the archive to this file", (v) => (output = v));
  o.bool("worktree-attributes", "read .gitattributes in working directory", (v) => (a.worktreeAttributes = v));
  o.bool("v,verbose", "report archived files on stderr", (v) => (a.verbose = v));
  o.str("mtime", "time", "set modification time of archive entries", (v) => (a.time = v === null ? null : approxidate(v, ctx.clock).time), { noNeg: true });
  o.num("set compression level", (n) => (a.level = n));
  o.group();
  o.bool("l,list", "list supported archive formats", (v) => (a.list = v));
  o.group();
  o.str("remote", "repo", "retrieve the archive from remote repository <repo>", (v) => (elsewhere = v));
  o.str("exec", "command", "path to the remote git-upload-archive command", (v) => (program = v));
  const rest = o.parse(args);
  if (elsewhere !== null) throw fatal("Unexpected option --remote");
  if (program !== null) throw fatal("the option '--exec' requires '--remote'");
  if (output !== null) throw fatal("Unexpected option --output");
  if (remote && extra.some((f) => "name" in f)) throw fatal("options '--add-file' and '--remote' cannot be used together");
  if (a.list) {
    if (rest.length) throw fatal(`extra command line parameter '${rest[0]}'`);
    return a;
  }
  if (!rest.length) throw o.usageError();
  a.extra = extra.map((f) => ("name" in f ? fileOnDisk(ctx, f.name, f.prefix) : f));
  a.treeish = rest[0]!;
  a.paths = rest.slice(1);
  return a;
}

function fileOnDisk(ctx: Context, name: BStr, prefix: BStr): ExtraFile {
  const path = ctx.abs(name);
  const st = ctx.fs.stat(path);
  if (!st) throw fatal(`File not found: ${name}`);
  if (!isReg(st.mode)) throw fatal(`Not a regular file: ${name}`);
  return { path: prefix + basename(name), source: basename(name), mode: st.mode & 0o100 ? MODE_EXEC : MODE_FILE, content: ctx.fs.readFile(path) };
}

function virtualFile(arg: BStr): ExtraFile {
  let path: BStr;
  let rest: BStr;
  if (arg[0] === '"') {
    const u = unquoteC(arg);
    if (!u) throw fatal(`unclosed quote: '${arg}'`);
    path = u.value;
    rest = arg.slice(u.end);
  } else {
    const at = arg.indexOf(":");
    path = at < 0 ? "" : arg.slice(0, at);
    rest = at < 0 ? "" : arg.slice(at);
  }
  if (rest[0] !== ":") throw fatal(`missing colon: '${arg}'`);
  if (path === "" && arg[0] !== '"') throw fatal(`empty file name: '${arg}'`);
  return { path, source: null, mode: MODE_FILE, content: unbin(rest.slice(1)) };
}
