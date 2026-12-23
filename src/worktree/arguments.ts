import type { Context } from "../context.js";
import { namedFile } from "../cli/filename.js";
import type { Options } from "../cli/options.js";
import type { Repository } from "../repository.js";
import { bin, type BStr } from "../util/bytes.js";
import { fatal, strerror } from "../util/errors.js";
import { unquoteC } from "../util/quote.js";

/** Paths and lists of paths from the command line and from files. */

/** A path below the work tree, with a trailing slash when it was given one. */
export function pathArgument(repo: Repository, arg: BStr): BStr {
  const path = repo.tryRepoPath(arg);
  if (path === null) {
    repo.refuseLost(arg);
    throw fatal(`'${arg}' is outside repository at '${repo.workTree}'`, "INVALID_ARGUMENT");
  }
  return path !== "" && !path.endsWith("/") && (arg === "" || /(^|\/)\.{0,2}$/.test(arg)) ? path + "/" : path;
}

/** Lines (unquoted where needed), or NUL-separated records. */
export function pathList(text: BStr, nul: boolean): BStr[] {
  return nul ? split(text, "\0") : split(text, "\n").map((l) => pathInLine(l));
}

function split(text: BStr, end: BStr): BStr[] {
  const list = text.split(end);
  if (list[list.length - 1] === "") list.pop();
  return list;
}

/** Paths from standard input, as they come. */
export function* inputPaths(ctx: Context, nul: boolean): Generator<BStr> {
  for (let line = ctx.stdin.readRecord(nul ? 0 : 10); line !== null; line = ctx.stdin.readRecord(nul ? 0 : 10)) {
    yield nul ? line : pathInLine(line);
  }
}

export function pathInLine(line: BStr, badQuote = "line is badly quoted"): BStr {
  const plain = beforeNul(line);
  if (plain[0] !== '"') return plain;
  const q = unquoteC(plain);
  if (!q) throw fatal(badQuote.replace("%s", plain));
  return beforeNul(q.value);
}

/** A line whose end may be CR LF. */
export function withoutCr(line: BStr): BStr {
  return line.endsWith("\r") ? line.slice(0, -1) : line;
}

function beforeNul(text: BStr): BStr {
  const end = text.indexOf("\0");
  return end < 0 ? text : text.slice(0, end);
}

/** `--pathspec-from-file` and `--pathspec-file-nul`, for commands that take a pathspec. */
export class PathspecFile {
  file: BStr | null = null;
  nul = false;

  declare(o: Options): Options {
    return o
      .str("pathspec-from-file", "file", "read pathspec from file", (v) => (this.file = v))
      .bool("pathspec-file-nul", "with --pathspec-from-file, pathspec elements are separated with NUL character", (v) => (this.nul = v));
  }

  /** The pathspec to use: the arguments, or what the file has. With `repo`, messages name the file from the top of the work tree. */
  args(ctx: Context, given: BStr[], repo: Repository | null = null): BStr[] {
    if (this.file === null) {
      if (this.nul) throw fatal("the option '--pathspec-file-nul' requires '--pathspec-from-file'");
      return given;
    }
    if (given.length) throw fatal("'--pathspec-from-file' and pathspec arguments cannot be used together");
    const file = namedFile(ctx, repo, this.file);
    if (file === null || file.path === "") return [];
    let text: BStr;
    try {
      text = bin(file.path === "-" ? ctx.stdin.readAll() : ctx.fs.readFile(file.path));
    } catch (e) {
      throw fatal(`could not open '${file.shown}' for reading: ${strerror(e)}`);
    }
    if (this.nul) return pathList(text, true);
    return split(text, "\n").map((l) => pathInLine(withoutCr(l), "line is badly quoted: %s"));
  }
}
