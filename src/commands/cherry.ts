import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import { splitMessage } from "../objects/commit.js";
import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { revisions } from "../revision/parse.js";
import { RevisionQuery, type WalkedCommit } from "../revision/rev-list.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";

const walk = (repo: Repository, args: BStr[]): WalkedCommit[] => [...RevisionQuery.parse(repo, args).walk()];

/** Which commits have no equivalent upstream yet. */
export function cherry(c: Invocation): number {
  const { repo, ctx } = c;
  let digits: number | null = 0;
  let verbose = 0;
  const p = new Options(ctx, ["git cherry [-v] [<upstream> [<head> [<limit>]]]"])
    .abbrev((n) => (digits = n))
    .count("v,verbose", "be verbose", () => verbose, (n) => (verbose = n));
  const args = p.parse(c.args);
  const names = revisions(repo);

  let [upstream = "", head = "HEAD"] = args;
  const limit = args[2];
  if (args.length === 0 || args.length > 3) {
    const tracked = names.tryUpstream(null);
    if (tracked === null) {
      ctx.err("Could not find a tracked remote branch, please specify <upstream> manually.\n");
      throw p.usageError();
    }
    upstream = tracked;
    head = "HEAD";
  }
  const commit = (name: BStr): Oid => {
    const oid = names.tryCommit(name);
    if (oid === null) throw fatal(`unknown commit ${name}`, "REVISION_NOT_FOUND");
    return oid;
  };
  const to = commit(head);
  const from = commit(upstream);
  if (to === from) return 0;
  // What the limit hides still counts for the comparison.
  const wanted = limit === undefined ? null : new Set(walk(repo, [to, `^${commit(limit)}`]).map((w) => w.oid));
  for (const w of walk(repo, ["--cherry", "--reverse", `${from}...${to}`])) {
    if (wanted && !wanted.has(w.oid)) continue;
    const oid = digits === 0 ? w.oid : names.abbrev(w.oid, digits);
    ctx.out(`${w.twin ? "-" : "+"} ${oid}${verbose ? " " + splitMessage(repo.commit(w.oid).message).subject : ""}\n`);
  }
  return 0;
}
