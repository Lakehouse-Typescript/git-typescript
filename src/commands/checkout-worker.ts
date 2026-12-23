import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import { carryOut } from "../worktree/workers.js";
import { WorkTree } from "../worktree/worktree.js";

/** Writes the files that another git process asks for. */
export function checkoutWorker(c: Invocation): number {
  const { ctx } = c;
  const o = new Options(ctx, ["git checkout--worker [<options>]"]).str("prefix", "string", "when creating files, prepend <string>", () => {});
  if (o.parse(c.args).length) throw o.usageError();
  const wt = new WorkTree(c.repo);
  for (const line of [...ctx.stdin.records()]) ctx.out(carryOut(wt, line));
  return 0;
}
