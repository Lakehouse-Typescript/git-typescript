import type { ByteSource } from "../platform/types.js";
import type { FsckOptions } from "../objects/fsck.js";
import type { ReceivePackOptions } from "../packs/receive.js";
import type { Repository } from "../repository.js";
import { asChild, readPackHead, takePack } from "../transport/take-pack.js";
import type { BStr } from "../util/bytes.js";
import type { Output } from "../util/io.js";

export interface TakeOptions {
  objectDir: BStr;
  /** Where to show progress, or null. */
  progress: Output | null;
  err: Output;
  /** Severities of what is found in the objects. */
  fsck: () => FsckOptions;
}

/** Store the pack a client sends. Returns what went wrong, in the words of a status report, or null. */
export async function receiveObjects(repo: Repository, source: ByteSource, o: TakeOptions): Promise<BStr | null> {
  const { config } = repo;
  const ctx = repo.ctx.derive({ stderr: o.err });
  const start = await readPackHead(source);
  if (typeof start === "string") return start;
  const limit = config.int("receive.unpacklimit") ?? config.int("transfer.unpacklimit") ?? 100;
  const loose = start.count < limit;
  const strict = config.bool("receive.fsckobjects") ?? config.bool("transfer.fsckobjects") ?? false;
  const max = config.int("receive.maxinputsize", 0);
  const options: ReceivePackOptions = { objectDir: o.objectDir, fixThin: true, unpackLimit: limit, maxSize: max || undefined, ...(strict ? { strict, fsck: o.fsck() } : {}) };
  const program = loose ? "unpack-objects" : "index-pack";
  const header = `--pack_header=${start.version},${start.count}`;
  const argv = [
    "git",
    ...(loose ? [program, header, ...(o.progress ? [] : ["-q"])] : [program, "--stdin", header, ...(o.progress ? [] : ["-q"]), "--report-end-of-input"]),
    ...(strict ? ["--strict"] : []),
    ...(loose ? [] : ["--fix-thin"]),
    ...(max ? [`--max-input-size=${max}`] : []),
  ];
  const done = await asChild(ctx, argv, () => takePack(repo.withContext(ctx), start.head, source, options, { receiving: null, resolving: o.progress && !loose ? "Resolving deltas" : null }));
  return done ? null : `${program} abnormal exit`;
}
