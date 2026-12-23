import type { Invocation } from "../cli/command.js";
import { runGit } from "../cli/nested.js";
import { Options } from "../cli/options.js";
import { canonicalKey, expandUser, keyProblem } from "../config/config.js";
import { protectedConfig } from "../setup.js";
import { submoduleEnvChanges } from "../submodule/repo.js";
import type { BStr } from "../util/bytes.js";
import { ExitError, fatal } from "../util/errors.js";

/** Run a command in every repository that a setting names. */
export async function forEachRepo(c: Invocation): Promise<number> {
  const { ctx } = c;
  let name: BStr | null = null;
  let keepGoing = false;
  const o = new Options(ctx, ["git for-each-repo --config=<config> [--] <arguments>"]);
  o.str("config", "config", "config key storing a list of repository paths", (v) => (name = v));
  o.bool("keep-going", "keep going even if command fails in a repository", (v) => (keepGoing = v));
  const args = o.parse(c.args, { stopAtNonOption: true });
  if (name === null) throw fatal("missing --config=<config>");
  const refuse = (why: string): ExitError => {
    ctx.error(why);
    ctx.err(`fatal: got bad config --config=${name}\n\n`);
    return o.usageError();
  };
  const key = canonicalKey(name);
  if (key === null) throw refuse(keyProblem(name));
  const { entries } = c.maybeRepo?.config ?? protectedConfig(ctx);
  const dirs = entries.filter((e) => e.key === key).map((e) => {
    if (e.value === null) throw refuse(`missing value for '${key}'`);
    return expandUser(e.value, ctx);
  });
  let failed = false;
  for (const dir of dirs) {
    const { status } = await runGit(ctx, ["-C", dir, ...args], { env: submoduleEnvChanges(null), stdin: "inherit", stdout: "inherit", stderr: "inherit" });
    if (status === 0) continue;
    if (!keepGoing) return status;
    failed = true;
  }
  return failed ? 1 : 0;
}
