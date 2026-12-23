import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { pending } from "../util/pending.js";
import type { DiffOptions } from "./options.js";
import type { ShowContext } from "./output.js";

/** One result against several parents (-c, --cc). `result` null means the work tree. */
export function showCombined(
  _repo: Repository,
  _parents: readonly Oid[],
  _result: Oid | null,
  _opts: DiffOptions,
  _cx: ShowContext & { dense: boolean; allPaths?: boolean; header?: () => BStr },
): void {
  pending("combined diff");
}
