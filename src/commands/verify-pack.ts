import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import { hashAlgo, SHA1 } from "../objects/hash.js";
import { verifyPackFile } from "../packs/verify.js";
import type { BStr } from "../util/bytes.js";
import { fatal, GitError } from "../util/errors.js";

export function verifyPack(c: Invocation): number {
  const { ctx } = c;
  let verbose = false;
  let statOnly = false;
  let format: BStr | null = null;
  const o = new Options(ctx, ["git verify-pack [-v | --verbose] [-s | --stat-only] [--] <pack>.idx..."]);
  o.bool("v,verbose", "verbose", (v) => (verbose = v));
  o.bool("s,stat-only", "show statistics only", (v) => (statOnly = v));
  o.str("object-format", "hash", "specify the hash algorithm to use", (v) => (format = v));
  const packs = o.parse(c.args);
  if (packs.length < 1) throw o.usageError();
  const algo = format === null ? (c.maybeRepo?.algo ?? SHA1) : hashAlgo(format);
  let bad = 0;
  for (const p of packs) {
    const path = p.replace(/\.idx$/, "").replace(/\.pack$/, "") + ".pack";
    let ok = true;
    try {
      if (!algo) throw fatal(`unknown hash algorithm '${format}'`);
      verifyPackFile({ ctx, repo: c.maybeRepo }, algo, ctx.abs(path), path, { stat: verbose || statOnly, statOnly });
    } catch (e) {
      if (!(e instanceof GitError)) throw e;
      ctx.err(`fatal: ${e.message}\n`);
      ok = false;
    }
    if (!ok) bad = 1;
    if (verbose || (statOnly && !ok)) ctx.out(`${path}: ${ok ? "ok" : "bad"}\n`);
  }
  return bad;
}
