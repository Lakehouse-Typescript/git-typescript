import type { HashName } from "../platform/types.js";

/** Lower-case hex object id. */
export type Oid = string;
export type ObjectType = "commit" | "tree" | "blob" | "tag";

export interface HashAlgo {
  readonly name: HashName;
  readonly rawsz: number;
  readonly hexsz: number;
  /** Four-byte identifier used in pack-adjacent files. */
  readonly formatId: number;
  /** Version byte used by commit-graph, midx and bitmap files. */
  readonly version: number;
  readonly nullOid: Oid;
  readonly emptyTree: Oid;
  readonly emptyBlob: Oid;
}

export const SHA1: HashAlgo = {
  name: "sha1",
  rawsz: 20,
  hexsz: 40,
  formatId: 0x73686131,
  version: 1,
  nullOid: "0".repeat(40),
  emptyTree: "4b825dc642cb6eb9a060e54bf8d69288fbee4904",
  emptyBlob: "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391",
};

export const SHA256: HashAlgo = {
  name: "sha256",
  rawsz: 32,
  hexsz: 64,
  formatId: 0x73323536,
  version: 2,
  nullOid: "0".repeat(64),
  emptyTree: "6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321",
  emptyBlob: "473a0f4c3be8a93681a267e3b1e9a7dcda1185436fe141f7749120a303721813",
};

export function hashAlgo(name: string): HashAlgo | null {
  return name === "sha1" ? SHA1 : name === "sha256" ? SHA256 : null;
}

export function isNullOid(oid: Oid): boolean {
  return /^0+$/.test(oid);
}

export function isOid(s: string, algo: HashAlgo): boolean {
  return s.length === algo.hexsz && /^[0-9a-f]+$/.test(s);
}

export const OBJECT_TYPES: readonly ObjectType[] = ["commit", "tree", "blob", "tag"];
export function isObjectType(s: string): s is ObjectType {
  return s === "commit" || s === "tree" || s === "blob" || s === "tag";
}

export interface RawObject {
  type: ObjectType;
  data: Uint8Array;
}
