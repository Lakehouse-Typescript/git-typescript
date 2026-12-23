import type { Context } from "../context.js";
import { fatal } from "../util/errors.js";
import { Fsck, FsckOptions } from "./fsck.js";
import type { HashAlgo, ObjectType } from "./hash.js";

/** Say what is wrong with the content of a new object and refuse it. */
export function refuseMalformed(ctx: Context, algo: HashAlgo, type: ObjectType, data: Uint8Array): void {
  if (type === "blob") return;
  const strict = new FsckOptions();
  strict.strict = true;
  const fsck = new Fsck(algo, strict, (p) => (ctx.error(`object fails fsck: ${p.message}`), true), (text) => ctx.error(text));
  if (fsck.object(type, data, "")) throw fatal("refusing to create malformed object", "OBJECT_CORRUPT");
}
