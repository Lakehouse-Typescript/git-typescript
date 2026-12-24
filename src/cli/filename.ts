import type { Repository } from "../repository.js";
import { expandUser } from "../config/config.js";
import type { Context } from "../context.js";
import type { BStr } from "../util/bytes.js";
import { resolve } from "../util/paths.js";

export interface NamedFile {
  path: BStr;
  /** As messages call it: from the top of the work tree. */
  shown: BStr;
}

/** What messages call a file that the user named: its path from the top of the work tree. */
export function shownName(repo: Repository | null, file: BStr): BStr {
  return file[0] === "/" || file === "-" || file === "" ? file : (repo?.prefix ?? "") + file;
}

/** For options that count from the top of the work tree. What is not there may still be near the user. */
export function fileFromTop(repo: Repository, file: BStr): BStr {
  const { ctx, prefix, workTree } = repo;
  if (prefix !== "" && workTree !== null) {
    const path = resolve(workTree, file);
    if (ctx.fs.stat(path)) return path;
  }
  return ctx.abs(file);
}

/** A file named on the command line. Null when it is marked as optional and does not exist. "-" and "" stay as they are. */
export function namedFile(ctx: Context, repo: Repository | null, arg: BStr): NamedFile | null {
  const optional = arg.startsWith(":(optional)");
  const file = optional ? expandUser(arg.slice(11), ctx) : arg;
  if (file === "" || file === "-") return { path: file, shown: file };
  const path = ctx.abs(file);
  if (optional && !ctx.fs.stat(path)) return null;
  return { path, shown: shownName(repo, file) };
}
