import type { ObjectType, Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { listObjects } from "../revision/objects.js";
import { fatal } from "../util/errors.js";
import { Progress } from "../util/progress.js";
import { Bits } from "./bits.js";
import { ewahChecksum, LOOKUP_TABLE, TYPE_ORDER } from "./file.js";
import { openBitmaps, type BitmapIndex } from "./open.js";

/** Compare the bitmap of a commit with a walk through its history, and say so on stderr. */
export function testBitmap(repo: Repository, commits: readonly Oid[]): void {
  const { ctx } = repo;
  const index = openBitmaps(repo);
  if (!index) throw fatal("failed to load bitmap indexes");
  if (commits.length !== 1) throw fatal("you must specify exactly one commit to test");
  const commit = commits[0]!;
  const { files, source, midx, count } = index;
  const top = files[files.length - 1]!;
  const loaded = top.flags & LOOKUP_TABLE ? `${top.count} entries` : `${top.count} entries loaded`;
  ctx.err(`Bitmap v1 test (${loaded}, ${count} total)\n`);
  const file = index.fileOf(commit);
  const want = file?.get(commit);
  if (!file || !want) throw fatal(`commit '${commit}' doesn't have an indexed bitmap`);
  const size = source.count;
  const span = file.spanOf(commit);
  ctx.err(`Found bitmap for '${commit}'. ${span} bits / ${ewahChecksum(want, span).toString(16).padStart(8, "0")} checksum\n`);
  ctx.err(`Located via ${midx ? `MIDX '${file.checksum}'` : `pack '${source.checksum}'`}.\n`);

  const seen = new Bits(size);
  const bar = new Progress(ctx, "Verifying bitmap entries", want.count());
  let done = 0;
  const only = typeCheck(index);
  for (const { oid, type } of listObjects(repo, { include: [commit] })) {
    const bit = source.find(oid);
    if (bit < 0) throw fatal(`object not in bitmap: '${oid}'`);
    only(bit, oid, type);
    seen.set(bit);
    bar.update(++done);
  }
  bar.stop();
  if (!seen.equals(want)) throw fatal("mismatch in bitmap results");
  ctx.err("OK!\n");
}

function typeCheck(index: BitmapIndex): (bit: number, oid: Oid, type: ObjectType) => void {
  return (bit, oid, type) => {
    const types = TYPE_ORDER.filter((t) => index.ofType(t).has(bit));
    if (types.length !== 1) throw fatal(`object '${oid}' does not have a unique type`);
    if (types[0] !== type) throw fatal(`object '${oid}': real type '${type}', expected: '${types[0]}'`);
  };
}
