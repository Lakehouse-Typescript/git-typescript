import type { Invocation } from "../cli/command.js";
import { RevisionQuery } from "../revision/rev-list.js";

export function revList(c: Invocation): number {
  const { ctx } = c;
  const repo = c.repo!;
  let count = false;
  const q = RevisionQuery.parse(repo, c.args, {
    unknown: (args, i) => {
      if (args[i] === "--count") count = true;
      else return 0;
      return 1;
    },
  });
  let n = 0;
  for (const w of q.walk()) {
    n++;
    if (count) continue;
    let l = w.mark + w.oid;
    if (q.parents) for (const p of w.shown) l += " " + p;
    if (q.children) for (const p of w.children ?? []) l += " " + p;
    ctx.out(l + "\n");
  }
  if (count) ctx.out(`${n}\n`);
  return 0;
}
