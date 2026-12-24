import type { Context } from "../context.js";
import { FsckOptions } from "../objects/fsck.js";
import { PackReceiver, type ReceivedPack, type ReceivePackOptions } from "../packs/receive.js";
import type { ByteSource } from "../platform/types.js";
import type { Repository } from "../repository.js";
import { concat, EMPTY, u32, type BStr } from "../util/bytes.js";
import { expandUser, missingValue } from "../config/config.js";
import { ExitError, GitError } from "../util/errors.js";
import { Progress } from "../util/progress.js";

export type PackProblem = "eof before pack header was fully read" | "protocol error (pack signature mismatch detected)" | "protocol error (pack version unsupported)";

const HEAD_SIZE = 12;

/** The first bytes of a pack, and how many objects it announces. */
export async function readPackHead(source: ByteSource): Promise<{ head: Uint8Array; version: number; count: number } | PackProblem> {
  let head: Uint8Array = EMPTY;
  while (head.length < HEAD_SIZE) {
    const b = await source.read();
    if (b === null) return "eof before pack header was fully read";
    head = concat([head, b]);
  }
  if (u32(head, 0) !== 0x5041434b) return "protocol error (pack signature mismatch detected)";
  const version = u32(head, 4);
  if (version !== 2 && version !== 3) return "protocol error (pack version unsupported)";
  return { head, version, count: u32(head, 8) };
}

export interface PackDisplay {
  /** Titles of the progress bars; null hides one from the user. */
  receiving: string | null;
  resolving: string | null;
  /** Nothing else comes behind the pack: read on to the end, so that the last words of the server stand before our own. */
  toEnd?: boolean;
}

export const UNPACKING = "Unpacking objects";
/** A pack of this size or less is here too fast for its speed to mean anything. */
const AT_ONCE = 65536;

/** Store a pack that arrives in pieces; `head` was read before. */
export async function takePack(repo: Repository, head: Uint8Array, source: ByteSource, options: ReceivePackOptions, show: PackDisplay): Promise<ReceivedPack> {
  const { ctx } = repo;
  let bar: Progress | null = null;
  let stage = "";
  const receiver = new PackReceiver(repo, {
    ...options,
    onProgress: (now, done, total, bytes) => {
      const [title, standard] = now === "Receiving" ? [show.receiving, "Receiving objects"] : [show.resolving, "Resolving deltas"];
      if (now !== stage) {
        stage = now;
        bar?.stop();
        bar = Progress.open(ctx, title !== null, title ?? standard, total);
        if (bar && title !== UNPACKING) bar.tooFast = AT_ONCE;
      }
      if (done > 0 || now !== "Receiving") bar?.update(done, bytes > 0 ? bytes : undefined);
      if (now === "Receiving" && done === total && !show.toEnd) bar?.stop();
    },
  });
  try {
    // The speed is measured from the header on.
    receiver.push(head.subarray(0, HEAD_SIZE));
    if (head.length > HEAD_SIZE) receiver.push(head.subarray(HEAD_SIZE));
    while (!receiver.done) {
      const b = await source.read();
      if (b === null) break;
      receiver.push(b);
    }
    if (show.toEnd) while (receiver.done && (await source.read()) !== null);
    const out = receiver.finish();
    const extra = receiver.completed;
    (bar as Progress | null)?.stop(extra ? `completed with ${extra} local object${extra === 1 ? "" : "s"}` : undefined);
    return out;
  } catch (e) {
    receiver.abort();
    throw e;
  }
}

/** Do `work` in place of a program, with the traces and error output it would have had. Returns null when it failed. */
export async function asChild<T>(ctx: Context, argv: readonly BStr[], work: () => Promise<T>): Promise<T | null> {
  const t = ctx.traceChild(argv, { cls: "?" });
  try {
    const r = await work();
    t.exit(0, 0);
    return r;
  } catch (e) {
    if (!(e instanceof ExitError || e instanceof GitError)) throw e;
    if (e instanceof GitError) {
      if (e.detail !== null) ctx.error(e.detail);
      ctx.report("fatal: ", e.message);
    }
    t.exit(0, 128);
    return null;
  }
}

export interface FsckSettings {
  /** As the value of --strict or --fsck-objects, "" when nothing is set. */
  text: BStr;
  /** Open the skip lists and put everything together. */
  load(): FsckOptions;
}

/** Severities from `<section>.fsck.*`. */
export function readFsckSettings(repo: Repository, section: "receive" | "fetch"): FsckSettings {
  const { ctx, config } = repo;
  const out = new FsckOptions();
  out.strict = true;
  const lists: BStr[] = [];
  const words: BStr[] = [];
  const prefix = `${section}.fsck.`;
  for (const e of config.entries) {
    if (!e.key.startsWith(prefix)) continue;
    if (e.value === null) throw missingValue(e);
    const id = e.key.slice(prefix.length);
    if (id === "skiplist") {
      const path = expandUser(e.value, ctx);
      lists.push(path);
      words.push(`skiplist=${path}`);
      continue;
    }
    try {
      out.set(id, e.value);
      words.push(`${id}=${e.value}`);
    } catch (x) {
      if (!(x instanceof GitError) || !x.message.startsWith("Unhandled message id")) throw x;
      ctx.warning(`${prefix.startsWith("fetch.") ? "Skipping" : "skipping"} unknown msg id '${id}'`);
    }
  }
  return {
    text: words.length ? `=${words.join(",")}` : "",
    load: () => {
      for (const path of lists) out.loadSkipFile(ctx.fs, ctx.abs(path), path, repo.algo);
      return out;
    },
  };
}
