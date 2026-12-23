import type { Context } from "../context.js";
import type { Oid } from "../objects/hash.js";
import { isNullOid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import type { Output } from "../util/io.js";
import { innerGit } from "./inner.js";

export interface ConnectedOptions {
  /** Refs that hideRefs hides from this side do not count as complete. */
  hiddenFrom?: "fetch" | "receive" | "uploadpack";
  /** Look at these instead of the repository's own surroundings. */
  env?: Record<string, BStr | undefined>;
  stderr?: "inherit" | "ignore" | Output;
  /** Title of a progress display. */
  progress?: boolean;
  /** Other ways than refs to tell what is complete, as options for rev-list. */
  known?: readonly BStr[];
  /** The refs there are cannot be relied on, as in a new clone or after deepening. */
  fresh?: boolean;
  /** Ends of history that are about to change. */
  shallowFile?: BStr;
  quiet?: boolean;
}

/** Whether everything that these objects need is here. */
export async function checkConnected(repo: Repository, oids: Iterable<Oid>, o: ConnectedOptions = {}): Promise<boolean> {
  const list = [...oids].filter((x) => !isNullOid(x));
  if (!list.length) return true;
  const { ctx } = repo;
  const args = ["rev-list", "--objects", "--stdin"];
  if (hasPromisor(repo)) {
    if (promised(repo, list)) return true;
    args.push("--exclude-promisor-objects");
  }
  args.push("--not");
  if (!o.fresh) {
    if (o.hiddenFrom) args.push(`--exclude-hidden=${o.hiddenFrom}`);
    args.push("--all");
  }
  args.push("--alternate-refs", "--quiet", `--connectivity-check=${o.fresh ? "full" : algorithm(ctx, repo)}`);
  if (o.progress) args.push("--progress=Checking connectivity");
  if (o.shallowFile !== undefined) args.unshift("--shallow-file", o.shallowFile);
  const r = await innerGit(ctx, args, { stdin: list.map((x) => x + "\n").join(""), env: { GIT_DIR: repo.gitDir, ...o.env }, stdout: "ignore", stderr: o.quiet ? "ignore" : (o.stderr ?? "inherit") });
  return r.status === 0;
}

/** Whether all of them came from promisor remotes, which then have the rest too. */
function promised(repo: Repository, oids: readonly Oid[]): boolean {
  repo.odb.refresh();
  const packs = repo.odb.packs().filter((p) => p.has("promisor"));
  return oids.every((x) => packs.some((p) => p.index.find(x) >= 0));
}

export function hasPromisor(repo: Repository): boolean {
  const { config } = repo;
  return !!config.get("extensions.partialclone") || config.entries.some((e) => /^remote\..*\.promisor$/s.test(e.key) && config.bool(e.key));
}

function algorithm(ctx: Context, repo: Repository): BStr {
  const v = repo.config.get("transfer.connectivitycheck") ?? "full";
  if (/^(full|incremental|auto(=\d+)?)$/.test(v)) return v;
  ctx.warning(`unknown transfer.connectivityCheck algorithm '${v}', using 'full'`);
  return "full";
}
