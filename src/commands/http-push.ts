import type { Invocation } from "../cli/command.js";
import { isUsageRequest } from "../cli/options.js";
import { HttpClient } from "../http/client.js";
import { davPush, type DavPushOptions } from "../http/push.js";
import { transportAllowed } from "../transport/allow.js";
import { ExitError, fatal } from "../util/errors.js";

const USAGE = "usage: git http-push [--all] [--dry-run] [--force] [--verbose] <remote> [<head>...]\n\n";

export async function httpPush(c: Invocation): Promise<number> {
  const { ctx } = c;
  const o: DavPushOptions = {};
  const usage = (): Error => {
    ctx.err(USAGE);
    return new ExitError(129);
  };
  if (isUsageRequest(c.args)) throw usage();
  let i = 0;
  for (; i < c.args.length; i++) {
    const a = c.args[i]!;
    if (a === "--all") o.all = true;
    else if (a === "--force") o.force = true;
    else if (a === "--dry-run") o.dryRun = true;
    else if (a === "--verbose") o.verbose = true;
    else if (a === "--helper-status") o.tell = (name, result, why) => ctx.out(`${result} ${name}${why === undefined ? "" : ` ${why}`}\n`);
    else if (a === "-d") o.remove = "merged";
    else if (a === "-D") o.remove = "any";
    else break;
  }
  const { repo } = c;
  const url = c.args[i];
  const specs = c.args.slice(i + 1);
  if (url === undefined) throw usage();
  if (o.remove && specs.length !== 1) throw fatal("You must specify only one branch name when deleting a remote branch", "INVALID_ARGUMENT");
  const base = url.endsWith("/") ? url : `${url}/`;
  const client = new HttpClient(ctx, repo.config, base, { allowed: (scheme) => transportAllowed(ctx, repo.config, scheme, false) });
  try {
    return await davPush(repo, client, base, specs, o);
  } finally {
    client.close();
  }
}
