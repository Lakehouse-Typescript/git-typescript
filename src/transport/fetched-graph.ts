import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { exists } from "../util/fsutil.js";
import { runGit } from "../cli/nested.js";

/** Bring the commit-graph up to date after a fetch; `news` null means that nobody kept track of what came. */
export async function noteCommits(repo: Repository, news: readonly Oid[] | null): Promise<void> {
  const { ctx } = repo;
  const info = `${repo.objectDir}/info`;
  const there = exists(ctx.fs, `${info}/commit-graph`) || exists(ctx.fs, `${info}/commit-graphs/commit-graph-chain`);
  if (there && news?.length === 0) return;
  const commits = there && news ? news.flatMap((x) => repo.peelTo(x, "commit") ?? []) : null;
  await ctx.trace.regionAsync("fetch", "write-commit-graph", () =>
    runGit(ctx, ["commit-graph", "write", "--split", "--no-progress", commits ? "--stdin-commits" : "--reachable"], { stdin: (commits ?? []).map((x) => x + "\n").join("") }),
  );
}
