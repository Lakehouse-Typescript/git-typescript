import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { pending } from "../util/pending.js";

export type QuoteStyle = "none" | "shell" | "perl" | "python" | "tcl";

export class RefFormat {
  constructor(
    readonly repo: Repository,
    readonly text: BStr,
    readonly quote: QuoteStyle = "none",
  ) {}
  /** One object that no ref needs to name. */
  formatObject(_oid: Oid, _name: BStr): BStr {
    return pending("ref formats");
  }
}
