import { runGit } from "../cli/nested.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import type { Lease } from "./push-check.js";
import type { SignPolicy } from "./send-pack.js";

/** What a push to a group of remotes tells the push to each of them. */
export interface PushFlags {
  force: boolean;
  dryRun: boolean;
  porcelain: boolean;
  prune: boolean;
  verify: boolean;
  followTags: boolean;
  setUpstream: boolean;
  ifIncludes: boolean;
  all: boolean;
  mirror: boolean;
  delete: boolean;
  tags: boolean;
  thin: boolean;
  signed: SignPolicy;
  receivePack: BStr | null;
  verbosity: number;
  /** null when neither way was asked for. */
  progress: boolean | null;
  family: 4 | 6 | undefined;
  recurse: BStr;
  leases: readonly Lease[];
}

/** Options that settings have a say in are always given, in case the user chose otherwise. */
function flags(o: PushFlags, options: readonly BStr[]): BStr[] {
  const on: (BStr | false)[] = [
    o.force && "--force", o.dryRun && "--dry-run", o.porcelain && "--porcelain", o.prune && "--prune", !o.verify && "--no-verify", o.setUpstream && "--set-upstream",
    o.all && "--all", o.mirror && "--mirror", o.delete && "--delete", o.tags && "--tags", !o.thin && "--no-thin",
    o.receivePack !== null && `--receive-pack=${o.receivePack}`,
    ...(o.verbosity < 0 ? ["-q"] : Array<BStr>(o.verbosity).fill("-v")),
    o.progress !== null && (o.progress ? "--progress" : "--no-progress"),
    o.family !== undefined && `--ipv${o.family}`,
  ];
  return [
    ...on.filter((x) => x !== false),
    o.followTags ? "--follow-tags" : "--no-follow-tags",
    o.ifIncludes ? "--force-if-includes" : "--no-force-if-includes",
    `--signed=${o.signed}`,
    `--recurse-submodules=${o.recurse}`,
    "--no-push-option", ...options.map((x) => `--push-option=${x}`),
    ...o.leases.map((l) => `--force-with-lease${l.ref === null ? "" : `=${l.ref}`}${l.expect === undefined ? "" : `:${l.expect ?? ""}`}`),
  ];
}

/** Push to several remotes, each in a command of its own. Returns the exit status. */
export async function pushMany(repo: Repository, names: readonly BStr[], refs: readonly BStr[], o: PushFlags, options: readonly BStr[]): Promise<number> {
  const { ctx } = repo;
  let status = 0;
  for (const name of names) {
    if (o.verbosity >= 0) ctx.out(`Pushing to ${name}\n`);
    const r = await runGit(ctx, ["push", ...flags(o, options), "--end-of-options", name, ...refs], { stdout: "inherit", stderr: "inherit" });
    if (r.status === 0) continue;
    ctx.error(`could not push to ${name}`);
    status = 1;
  }
  return status;
}
