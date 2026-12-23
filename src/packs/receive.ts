import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { pending } from "../util/pending.js";

export interface ReceivePackOptions {
  /** Complete a thin pack from objects already here. */
  fixThin?: boolean;
  /** Keep-file text; "" for an empty one. */
  keep?: BStr | null;
  promisor?: BStr | null;
  /** Object directory to store into; default the repository's own. */
  objectDir?: BStr;
  /** Check objects as fsck would. */
  strict?: boolean;
  /** Below this many objects, store them loose. */
  unpackLimit?: number;
  onProgress?: (stage: "Receiving" | "Resolving", done: number, total: number, bytes: number) => void;
}
/** Take in a pack stream, index it and store it. */
export class PackReceiver {
  constructor(
    readonly repo: Repository,
    readonly options: ReceivePackOptions = {},
  ) {}
  push(_chunk: Uint8Array): void {
    pending("pack receiving");
  }
  /** Finish; returns the pack checksum, or null when objects were stored loose. */
  finish(): { pack: Oid | null; objects: number } {
    return pending("pack receiving");
  }
}
