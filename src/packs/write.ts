import type { ObjectType, Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { pending } from "../util/pending.js";

export interface PackInput {
  oid: Oid;
  type?: ObjectType;
  /** Path, used to line up likely delta partners. */
  path?: BStr;
}
export interface PackWriteOptions {
  thin?: boolean;
  /** Objects the receiver has, usable as delta bases of a thin pack. */
  have?: readonly Oid[];
  ofsDelta?: boolean;
  window?: number;
  depth?: number;
  level?: number;
  reuse?: boolean;
  onProgress?: (stage: "Counting" | "Compressing" | "Writing", done: number, total: number) => void;
}
/** Send a pack of the given objects to `emit`; returns its checksum. */
export function writePack(_repo: Repository, _objects: Iterable<PackInput>, _emit: (chunk: Uint8Array) => void, _o: PackWriteOptions = {}): Oid {
  return pending("pack writing");
}
