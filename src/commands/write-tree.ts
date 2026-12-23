import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import type { BStr } from "../util/bytes.js";
import { fatal, GitError } from "../util/errors.js";

export function writeTree(c: Invocation): number {
  const { ctx, repo } = c;
  let missingOk = false;
  let prefix: BStr | null = null;
  new Options(ctx, ["git write-tree [--missing-ok] [--prefix=<prefix>/]"])
    .bool("missing-ok", "allow missing objects", (v) => (missingOk = v))
    .str("prefix", "prefix>/", "write tree object for a subdirectory <prefix>", (v) => (prefix = v), { hint: "<prefix>/" })
    .flag("ignore-cache-tree", "only useful for debugging", () => {}, { hidden: true })
    .parse(c.args);
  const ix = repo.readIndex();
  let oid;
  try {
    oid = ix.writeTree({ missingOk, ...(prefix !== null ? { prefix } : {}) });
  } catch (e) {
    if (e instanceof GitError && (e.code === "INDEX_CONFLICT" || e.code === "OBJECT_NOT_FOUND")) {
      if (e.code === "OBJECT_NOT_FOUND") ctx.error(e.message);
      throw fatal("git-write-tree: error building trees");
    }
    throw e;
  }
  if (ix.cacheChanged) ix.tryWrite();
  ctx.out(oid + "\n");
  return 0;
}
