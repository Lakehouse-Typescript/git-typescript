import type { Invocation } from "../cli/command.js";
import { applyArguments } from "../apply/arguments.js";
import { Applier } from "../apply/engine.js";
import type { Config } from "../config/config.js";
import { protectedConfig } from "../setup.js";
import { bin, type BStr } from "../util/bytes.js";
import { ExitError, isErrno, strerror } from "../util/errors.js";

/** Settings for a command that also works outside of repositories. */
export const configOf = (c: Invocation): Config => c.maybeRepo?.config ?? protectedConfig(c.ctx);

export function apply(c: Invocation): number {
  const { ctx } = c;
  const repo = c.maybeRepo;
  const config = configOf(c);
  const { options, names } = applyArguments(ctx, config, c.args, repo !== null);

  const inputs = function* (): Generator<{ name: BStr; text: BStr }> {
    for (const given of names.length ? names : ["-"]) {
      if (given === "-") {
        yield { name: "<stdin>", text: bin(ctx.stdin.readAll()) };
        continue;
      }
      const name = given.startsWith("/") ? given : (repo?.prefix ?? "") + given;
      let text: BStr;
      try {
        text = bin(ctx.fs.readFile(ctx.abs(given)));
      } catch (e) {
        ctx.error(isErrno(e, "EISDIR") ? `failed to read patch: ${strerror(e)}` : `can't open patch '${name}': ${strerror(e)}`);
        throw new ExitError(128);
      }
      yield { name, text };
    }
  };
  const a = new Applier(ctx, repo, options, config);
  const status = a.run(inputs());
  a.replay();
  return status;
}
