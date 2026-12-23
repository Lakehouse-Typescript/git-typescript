import type { Oid } from "../objects/hash.js";
import type { BStr } from "../util/bytes.js";

/** Put something else in place of each full object id in a text; null leaves it. */
export function replaceIds(text: BStr, hexsz: number, to: (oid: Oid) => BStr | null): BStr {
  return text.replace(new RegExp(`(?<![0-9a-f])[0-9a-f]{${hexsz}}(?![0-9a-f])`, "g"), (oid) => to(oid) ?? oid);
}
