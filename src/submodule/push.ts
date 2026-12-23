import { LOOKUP_RULES } from "../refs/names.js";
import type { Repository } from "../repository.js";
import { parseRefspecs } from "../transport/refspec.js";
import { remotesOf } from "../transport/remote.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";

/**
 * Whether a push of the superproject can be repeated in this submodule with
 * the same remote name and refspecs. `head` is what the superproject has
 * checked out.
 */
export function checkPush(sub: Repository, head: BStr, remote: BStr, refspecs: readonly BStr[]): void {
  const r = remotesOf(sub).get(remote);
  if (!r?.configured) throw fatal(`remote '${remote}' not configured`);
  for (const s of parseRefspecs(refspecs, "push")) {
    if (s.pattern || s.matching) continue;
    if (s.src === "HEAD") {
      if (sub.headRef() !== head) throw fatal("HEAD does not match the named branch in the superproject");
      continue;
    }
    if (countMatches(sub, s.src) !== 1) throw fatal(`src refspec '${s.src}' must name a ref`);
  }
}

/** Refs that a possibly shortened name can stand for. */
function countMatches(sub: Repository, name: BStr): number {
  return new Set(LOOKUP_RULES.map((rule) => rule(name)).filter((r) => r.startsWith("refs/") && sub.refs.resolve(r) !== null)).size;
}
