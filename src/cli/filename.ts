import type { Repository } from "../repository.js";
import { expandUser } from "../config/config.js";
import type { Context } from "../context.js";
import type { BStr } from "../util/bytes.js";

export interface NamedFile {
  path: BStr;
  /** As messages call it: from the top of the work tree. */
  shown: BStr;
}

/** A file named on the command line. Null when it is marked as optional and does not exist. "-" and "" stay as they are. */
export function namedFile(ctx: Context, repo: Repository | null, arg: BStr): NamedFile | null {
  const optional = arg.startsWith(":(optional)");
  const file = optional ? expandUser(arg.slice(11), ctx) : arg;
  if (file === "" || file === "-") return { path: file, shown: file };
  const path = ctx.abs(file);
  if (optional && !ctx.fs.stat(path)) return null;
  return { path, shown: file[0] === "/" ? file : (repo?.prefix ?? "") + file };
}
