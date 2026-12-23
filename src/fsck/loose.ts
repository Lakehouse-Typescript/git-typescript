import { isObjectType, type ObjectType, type Oid } from "../objects/hash.js";
import { MAX_HEADER } from "../objects/odb.js";
import type { Repository } from "../repository.js";
import { bin, unbin, type BStr } from "../util/bytes.js";
import { isMissing, strerror } from "../util/errors.js";

/** Read a loose object file for checking. Null when it is damaged, which has been reported then. */
export function readLooseFile(repo: Repository, path: BStr, shown: BStr, oid: Oid, streamFrom: number): { type: ObjectType; data: Uint8Array } | null {
  const { ctx, algo } = repo;
  const { platform } = ctx;
  const { zlib } = platform;
  const fail = (...m: BStr[]): null => {
    for (const x of m) ctx.error(x);
    ctx.error(`${oid}: object corrupt or missing: ${shown}`);
    return null;
  };
  let raw: Uint8Array;
  try {
    raw = ctx.fs.readFile(path);
  } catch (e) {
    return fail(`unable to ${isMissing(e) ? "open" : "mmap"} ${shown}: ${strerror(e)}`);
  }
  if (raw.length === 0) return fail(`object file ${shown} is empty`, `unable to mmap ${shown}: No such file or directory`);
  let head: Uint8Array;
  try {
    head = zlib.inflatePrefix(raw, MAX_HEADER + 1);
  } catch (e) {
    return fail(...streamProblem(e), `unable to unpack header of ${shown}`);
  }
  const nul = head.subarray(0, MAX_HEADER).indexOf(0);
  if (nul < 0) return fail(`unable to unpack header of ${shown}`);
  const text = bin(head, 0, nul);
  const [, type, digits] = /^([^ ]*) (0|[1-9]\d*)$/.exec(text) ?? [];
  if (type === undefined) return fail(`unable to parse header of ${shown}`);
  if (!isObjectType(type)) return fail(`unable to parse type from header '${text}' of ${shown}`);
  const size = Number(digits);
  const streamed = type === "blob" && size > streamFrom;
  const damaged = (what: BStr): null => fail(...(streamed ? [what] : [what, `unable to unpack contents of ${shown}`]));
  let data: Uint8Array;
  let consumed: number;
  try {
    ({ data, consumed } = zlib.inflate(raw, nul + 1 + size));
  } catch (e) {
    for (const m of streamProblem(e)) ctx.error(m);
    return damaged(`corrupt loose object '${oid}'`);
  }
  if (consumed < raw.length) return damaged(`garbage at end of loose object '${oid}'`);
  data = data.subarray(nul + 1);
  if (data.length !== size) return damaged(`corrupt loose object '${oid}'`);
  const real = platform.hash(algo.name, unbin(text + "\0"), data);
  if (real === oid) return { type, data };
  if (streamed) return fail(`hash mismatch for ${shown} (expected ${oid})`);
  ctx.error(`${real}: hash-path mismatch, found at: ${shown}`);
  return null;
}

/** What to say about a stream besides that it is bad. */
function streamProblem(e: unknown): BStr[] {
  const { message, code } = e as { message: string; code?: string };
  if (code === "Z_BUF_ERROR") return [];
  return [message === "need dictionary" ? "inflate: needs dictionary" : `inflate: data stream error (${message})`];
}
