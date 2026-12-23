import type { Context } from "../context.js";
import type { BStr } from "../util/bytes.js";
import { fatal, strerror } from "../util/errors.js";
import { mkdirs, writeText } from "../util/fsutil.js";

/** Make older programs still take the directory for a repository, though not a usable one, when refs are kept elsewhere. */
export function writeRefStubs(ctx: Context, gitDir: BStr, commonDir: BStr, why: BStr, adjust: (path: BStr, isDirectory: boolean) => void): void {
  const { fs } = ctx;
  writeText(fs, `${gitDir}/HEAD`, "ref: refs/heads/.invalid\n");
  adjust(`${gitDir}/HEAD`, false);
  mkdirs(fs, `${commonDir}/refs`, (made) => adjust(made, true));
  try {
    writeText(fs, `${commonDir}/refs/heads`, why + "\n");
  } catch (e) {
    throw fatal(`could not open '${commonDir}/refs/heads' for writing: ${strerror(e)}`);
  }
  adjust(`${commonDir}/refs/heads`, false);
}

export const REFTABLE_STUB = "this repository uses the reftable format";
