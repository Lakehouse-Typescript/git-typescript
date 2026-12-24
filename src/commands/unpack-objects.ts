import type { Invocation } from "../cli/command.js";
import { isUsageRequest } from "../cli/options.js";
import { FsckOptions } from "../objects/fsck.js";
import { parseHeaderOption } from "../packs/entry.js";
import { PackUnpacker, type UnpackOptions } from "../packs/unpack.js";
import { fatal } from "../util/errors.js";
import { Progress } from "../util/progress.js";

const USAGE = "usage: git unpack-objects [-n] [-q] [-r] [--strict]\n";

export function unpackObjects(c: Invocation): number {
  const { ctx, repo } = c;
  let quiet = !ctx.stderr.isTTY;
  const o: UnpackOptions = {};
  for (const a of c.args) {
    if (a === "-n") o.dryRun = true;
    else if (a === "-q") quiet = true;
    else if (a === "-r") o.recover = true;
    else if (a === "--strict" || a.startsWith("--strict=")) {
      o.fsck = new FsckOptions();
      o.fsck.strict = true;
      o.links = true;
      const { fsck } = o;
      if (a.length > 9) fsck.setMany(a.slice(9), (path) => fsck.loadSkipFile(ctx.fs, ctx.abs(path), path, repo.algo));
    } else if (a.startsWith("--pack_header=")) {
      o.header = parseHeaderOption(a.slice(14)) ?? undefined;
      if (!o.header) throw fatal(`bad --pack_header: ${a.slice(14)}`);
    } else if (a.startsWith("--max-input-size=")) o.maxSize = parseInt(a.slice(17), 10) || 0;
    else {
      const asked = isUsageRequest(c.args);
      (asked ? ctx.stdout : ctx.stderr).write(USAGE);
      return asked ? 0 : 129;
    }
  }
  let bar: Progress | null = null;
  if (!quiet) {
    o.onProgress = (_, done, total, bytes) => {
      bar ??= Progress.open(ctx, ctx.stderr.isTTY, "Unpacking objects", total);
      if (done > 0) bar?.update(done, bytes);
    };
  }
  const x = new PackUnpacker(repo, o);
  try {
    while (!x.stream.done) {
      const b = ctx.stdin.readSome();
      if (b.length === 0) break;
      x.push(b);
    }
    x.finish();
  } finally {
    x.close();
  }
  (bar as Progress | null)?.stop();
  ctx.stdout.write(x.stream.rest);
  return x.failed ? 1 : 0;
}
