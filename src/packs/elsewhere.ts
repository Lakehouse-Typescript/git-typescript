import { missingValue } from "../config/config.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { isOid, type Oid } from "../objects/hash.js";

/** Objects that a client can load from another server instead, by the first of these protocols that fits. */
export class Elsewhere {
  private readonly at = new Map<Oid, { pack: Oid; uri: BStr }>();
  private readonly left = new Set<Oid>();

  constructor(repo: Repository, protocols: readonly BStr[]) {
    const { algo } = repo;
    for (const e of repo.config.all("uploadpack.blobpackfileuri")) {
      const { value } = e;
      if (value === null) throw missingValue(e);
      const [oid = "", pack = "", ...uri] = value.split(" ");
      const object = oid.toLowerCase();
      if (!uri.length || !isOid(object, algo) || !isOid(pack.toLowerCase(), algo)) {
        throw fatal(`value of uploadpack.blobpackfileuri must be of the form '<object-hash> <pack-hash> <uri>' (got '${value}')`);
      }
      if (this.at.has(object)) throw fatal(`object already configured in another uploadpack.blobpackfileuri (got '${value}')`);
      this.at.set(object, { pack: pack.toLowerCase(), uri: uri.join(" ") });
    }
    for (const [oid, { uri }] of this.at) if (!protocols.some((p) => uri.startsWith(`${p}:`))) this.at.delete(oid);
  }

  get none(): boolean {
    return this.at.size === 0;
  }

  /** Names of the packs to load, and where from. */
  get used(): BStr[] {
    return [...this.left].map((oid) => this.at.get(oid)!).map(({ pack, uri }) => `${pack} ${uri}`);
  }

  /** Leave an object out if it can be had there. */
  takes(oid: Oid): boolean {
    if (!this.at.has(oid)) return false;
    this.left.add(oid);
    return true;
  }
}
