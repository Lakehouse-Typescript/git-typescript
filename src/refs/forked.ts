import type { Repository } from "../repository.js";
import { revisions } from "../revision/parse.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { hasGlob, wildRegExp } from "../util/wildmatch.js";

/** A test for upstreams given by name, by remote, or by a glob over their short names. */
export function upstreamMatcher(repo: Repository, args: readonly BStr[]): (ref: BStr) => boolean {
  const names = new Set<BStr>();
  const globs: RegExp[] = [];
  for (const a of args) {
    const m = a === "" ? null : revisions(repo).findRef(a);
    if (m && /^refs\/(heads|remotes)\//.test(m.ref)) names.add(m.ref);
    else {
      const re = hasGlob(a) ? wildRegExp(a, { pathname: true }) : null;
      if (re === null) throw fatal(`'${a}' is not a valid branch or pattern`, "INVALID_ARGUMENT");
      globs.push(re);
    }
  }
  return (ref) => {
    if (names.has(ref)) return true;
    const short = ref.replace(/^refs\/(heads|remotes)\//, "");
    return globs.some((g) => g.test(short));
  };
}
