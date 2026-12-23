import { StreamInflate } from "../platform/zlib/stream.js";
import { fatal } from "../util/errors.js";
import type { Oid } from "./hash.js";
import type { ObjectDatabase } from "./odb.js";

const CHUNK = 1 << 16;
const MAX_HEADER = 64;

/** Read an object piece by piece. Loose objects and packed ones that are no deltas are never in memory as a whole. */
export function pourObject(odb: ObjectDatabase, oid: Oid, emit: (data: Uint8Array) => void): void {
  oid = odb.replaced(oid);
  const info = odb.info(oid);
  if (info.where === "loose") return pourLoose(odb, oid, emit);
  const at = odb.findPacked(oid);
  const entry = at?.pack.entry(at.offset);
  if (!at || !entry || entry.baseOffset !== undefined || entry.baseOid !== undefined) return emit(odb.read(oid).data);
  const inflate = new StreamInflate(emit);
  for (let pos = entry.dataAt; !inflate.done; ) {
    const b = at.pack.file.slice(pos, CHUNK);
    if (b.length === 0) throw broken(oid);
    pos += feed(inflate, b, oid);
  }
}

const broken = (oid: Oid): Error => fatal(`unable to read ${oid}`, "OBJECT_CORRUPT");

function feed(inflate: StreamInflate, b: Uint8Array, oid: Oid): number {
  try {
    inflate.push(b);
  } catch (e) {
    if ((e as { code?: string }).code?.startsWith("Z_")) throw broken(oid);
    throw e;
  }
  return b.length;
}

function pourLoose(odb: ObjectDatabase, oid: Oid, emit: (data: Uint8Array) => void): void {
  const { fs } = odb;
  const fd = fs.open(odb.findLoose(oid)!, "r");
  let inHeader = true;
  const inflate = new StreamInflate((data) => {
    if (inHeader) {
      const end = data.indexOf(0);
      if (end < 0 || end > MAX_HEADER) throw broken(oid);
      inHeader = false;
      data = data.subarray(end + 1);
      if (data.length === 0) return;
    }
    emit(data);
  });
  const buf = new Uint8Array(CHUNK);
  try {
    while (!inflate.done) {
      const n = fs.read(fd, buf, 0, CHUNK, null);
      if (n === 0) throw broken(oid);
      feed(inflate, buf.subarray(0, n), oid);
    }
  } finally {
    fs.close(fd);
  }
}
