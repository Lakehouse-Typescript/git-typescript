import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { pending } from "../util/pending.js";

export interface SignatureCheck {
  /** G good, B bad, U good with unknown validity, X expired, Y expired key, R revoked key, E cannot check, N none. */
  result: "G" | "B" | "U" | "X" | "Y" | "R" | "E" | "N";
  signer: BStr;
  key: BStr;
  fingerprint: BStr;
  primaryKey: BStr;
  trust: BStr;
  /** Human-readable output, and the raw status lines. */
  output: BStr;
  raw: BStr;
}
/** Sign with the configured program (OpenPGP, X.509 or SSH). `key` null uses user.signingKey or the committer. */
export function signBuffer(_repo: Repository, _data: BStr, _key: BStr | null = null): BStr {
  return pending("signing");
}
export function checkSignature(_repo: Repository, _payload: BStr, _signature: BStr): SignatureCheck {
  return pending("signature checking");
}
