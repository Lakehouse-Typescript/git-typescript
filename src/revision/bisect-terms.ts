import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { readText } from "../util/fsutil.js";

export interface BisectTerms {
  bad: BStr;
  good: BStr;
}

/** The words the bisection in progress uses for its two sides. */
export function bisectTerms(repo: Repository): BisectTerms {
  const t = readText(repo.ctx.fs, repo.gitPath("BISECT_TERMS"));
  const [bad, good] = t === null ? [] : t.split("\n");
  return { bad: bad || "bad", good: good || "good" };
}
