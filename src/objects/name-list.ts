import { trimBytes, type BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { isOid, type HashAlgo, type Oid } from "./hash.js";

/** Object names from a file, one per line; "#" starts a comment. */
export function parseNameList(text: BStr, algo: HashAlgo): Oid[] {
  const out: Oid[] = [];
  for (const raw of text.split("\n")) {
    const nul = raw.indexOf("\0");
    const line = trimBytes((nul < 0 ? raw : raw.slice(0, nul)).replace(/#.*/s, ""));
    if (line === "" && nul < 0) continue;
    if (nul >= 0 || !isOid(line, algo)) throw fatal(`invalid object name: ${line}`);
    out.push(line);
  }
  return out;
}
