import { FsckOptions } from "../objects/fsck.js";
import type { Repository } from "../repository.js";
import { PackReceiver, type ReceivePackOptions } from "../packs/receive.js";
import type { ByteSource } from "../platform/types.js";
import { expandUser, missingValue } from "../config/config.js";
import { concat, u32, type BStr } from "../util/bytes.js";
import { ExitError, GitError } from "../util/errors.js";
import type { Output } from "../util/io.js";
import { Progress } from "../util/progress.js";

export interface TakeOptions {
  objectDir: BStr;
  /** Where to show progress, or null. */
  progress: Output | null;
  err: Output;
}

/** Store the pack a client sends. Returns what went wrong, in the words of a status report, or null. */
export async function receiveObjects(repo: Repository, source: ByteSource, o: TakeOptions): Promise<BStr | null> {
  const { config } = repo;
  const ctx = repo.ctx.derive({ stderr: o.err });
  let head: Uint8Array = new Uint8Array(0);
  while (head.length < 12) {
    const b = await source.read();
    if (b === null) return "eof before pack header was fully read";
    head = concat([head, b]);
  }
  if (u32(head, 0) !== 0x5041434b) return "protocol error (pack signature mismatch detected)";
  const version = u32(head, 4);
  if (version !== 2 && version !== 3) return "protocol error (pack version unsupported)";
  const limit = config.int("receive.unpacklimit") ?? config.int("transfer.unpacklimit") ?? 100;
  const loose = u32(head, 8) < limit;
  const strict = config.bool("receive.fsckobjects") ?? config.bool("transfer.fsckobjects") ?? false;
  const options: ReceivePackOptions = {
    objectDir: o.objectDir,
    fixThin: true,
    unpackLimit: limit,
    maxSize: config.int("receive.maxinputsize", 0) || undefined,
    ...(strict ? { strict, fsck: fsckOptions(repo, "receive") } : {}),
  };
  let bar: Progress | null = null;
  if (o.progress && !loose) {
    options.onProgress = (stage, done, total) => {
      if (stage === "Resolving") (bar ??= new Progress(ctx, "Resolving deltas", total)).update(done);
    };
  }
  const receiver = new PackReceiver(repo.withContext(ctx), options);
  try {
    receiver.push(head);
    while (!receiver.done) {
      const b = await source.read();
      if (b === null) break;
      receiver.push(b);
    }
    receiver.finish();
    const extra = receiver.completed;
    (bar as Progress | null)?.stop(extra ? `completed with ${extra} local object${extra === 1 ? "" : "s"}` : undefined);
    return null;
  } catch (e) {
    if (e instanceof ExitError || e instanceof GitError) {
      if (e instanceof GitError) ctx.err(`fatal: ${e.message}\n`);
      receiver.abort();
      return `${loose ? "unpack-objects" : "index-pack"} abnormal exit`;
    }
    throw e;
  }
}

/** Severities from `<section>.fsck.*`. */
export function fsckOptions(repo: Repository, section: "receive" | "fetch"): FsckOptions {
  const out = new FsckOptions();
  out.strict = true;
  const prefix = `${section}.fsck.`;
  for (const e of repo.config.entries) {
    if (!e.key.startsWith(prefix)) continue;
    if (e.value === null) throw missingValue(e);
    const id = e.key.slice(prefix.length);
    if (id === "skiplist") {
      const path = expandUser(e.value, repo.ctx);
      out.loadSkipFile(repo.ctx.fs, repo.ctx.abs(path), path, repo.algo);
      continue;
    }
    try {
      out.set(id, e.value);
    } catch (x) {
      if (!(x instanceof GitError) || !x.message.startsWith("Unhandled message id")) throw x;
      repo.ctx.warning(`skipping unknown msg id '${id}'`);
    }
  }
  return out;
}
