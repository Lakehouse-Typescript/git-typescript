import type { Invocation } from "../cli/command.js";
import { isUsageRequest } from "../cli/options.js";
import { revisions } from "../revision/parse.js";
import { toHex, type BStr } from "../util/bytes.js";
import { ExitError, fatal, isErrno } from "../util/errors.js";
import { join } from "../util/paths.js";

const USAGE = "usage: git unpack-file <blob>\n";

export function unpackFile(c: Invocation): number {
  const { ctx } = c;
  if (isUsageRequest(c.args)) {
    ctx.out(USAGE);
    return 0;
  }
  if (c.args.length !== 1) {
    ctx.err(USAGE);
    throw new ExitError(129);
  }
  const { repo } = c;
  const name = c.args[0]!;
  const f = revisions(repo).find(name);
  if (!f) throw fatal(`Not a valid object name ${name}`, "REVISION_NOT_FOUND");
  const o = repo.odb.tryRead(f.oid);
  if (o?.type !== "blob") throw fatal(`unable to read blob object ${f.oid}`, "NOT_FOUND");
  const dir = repo.workTree ?? ctx.cwd;
  for (;;) {
    const file: BStr = `.merge_file_${toHex(ctx.platform.randomBytes(3))}`;
    try {
      ctx.fs.writeFile(join(dir, file), o.data, { flag: "wx", mode: 0o600 });
      ctx.out(file + "\n");
      return 0;
    } catch (e) {
      if (!isErrno(e, "EEXIST")) throw e;
    }
  }
}
